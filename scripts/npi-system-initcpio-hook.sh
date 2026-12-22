#!/usr/bin/ash
# mkinitcpio runtime hook: no mounted lower layer refers to the backing disk.
run_hook() {
    mount_handler=npi_mount_root
}

npi_mount_root() {
    if ! npi_load_root "$1"; then
        err 'RAM root could not be restored completely. No disk-backed fallback will boot.'
        launch_interactive_shell --exec
    fi
}

npi_load_root() {
    newroot=$1
    mkdir -p /run/npi/medium /run/npi/ram /run/npi/writable /run/npi/overlay
    mount -t ext4 -o ro "$root" /run/npi/medium || return 1
    memory_kib=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
    budget=$((memory_kib * 1024 * 3 / 4))
    [ "$budget" -le 3221225472 ] || budget=3221225472
    upper_bytes=$((budget / 3))
    image_bytes=$((budget - upper_bytes))
    # Separate mounts prevent lazy module copies from consuming the backing
    # file's capacity and turning ordinary Btrfs ENOSPC into loop I/O errors.
    # These are capacity limits, not physical-memory reservations.
    mount -t tmpfs -o "size=$image_bytes,mode=0700,noswap" npi-images /run/npi/ram || return 1
    mount -t tmpfs -o "size=$upper_bytes,mode=0700,noswap" npi-writable /run/npi/writable || return 1
    mkdir -p /run/npi/ram/lower
    cp /run/npi/medium/.npi-system/core.squashfs /run/npi/ram/core.squashfs || return 1
    (cd /run/npi/ram && sha256sum -c /run/npi/medium/.npi-system/core.sha256) || return 1
    [ "$upper_bytes" -ge 268435456 ] || { err 'Insufficient RAM capacity for writable state'; return 1; }
    truncate -s "$upper_bytes" /run/npi/writable/upper.img || return 1
    mkfs.btrfs -q -f -m single -d single /run/npi/writable/upper.img || return 1
    mount -t btrfs -o loop /run/npi/writable/upper.img /run/npi/overlay || return 1
    pointer=/run/npi/medium/.npi-system/current
    recovery=$(getarg npi_recover '')
    case "$recovery" in
        '') ;;
        previous) [ -f "$pointer" ] || return 1 ;;
        *) err 'Only npi_recover=previous is supported'; return 1 ;;
    esac
    if [ -e "$pointer" ]; then
        {
            read -r generation || return 1
            if [ "$recovery" = previous ]; then
                read -r generation || return 1
            fi
        } < "$pointer"
        case "$generation" in
            generation-*)
                suffix=${generation#generation-}
                [ "${#suffix}" -eq 32 ] || return 1
                case "$suffix" in *[!0-9a-f]*) return 1 ;; esac
                ;;
            *) err 'Invalid NPI persistence pointer; refusing an ambiguous boot'; return 1 ;;
        esac
        state="/run/npi/medium/.npi-system/$generation"
        (cd "$state" && sha256sum -c SHA256SUMS) || return 1
        # Receive readonly, then clone writable; never clear received_uuid by
        # toggling a received snapshot's readonly property.
        (set -o pipefail; zstd -dc "$state/root.btrfs.zst" | btrfs receive /run/npi/overlay) || return 1
        received=
        for candidate in /run/npi/overlay/save-*; do
            [ -d "$candidate" ] || return 1
            [ -z "$received" ] || return 1
            received=$candidate
        done
        [ -n "$received" ] || return 1
        btrfs subvolume snapshot "$received" /run/npi/overlay/state || return 1
        btrfs subvolume delete "$received" || return 1
        btrfs subvolume sync /run/npi/overlay || return 1
        cp "$state/modules" /run/npi/modules || return 1
        mkdir -p /run/extensions
        while IFS= read -r module; do
            case "$module" in recovery|network|filesystems|development) ;; *) return 1 ;; esac
            cp "/run/npi/medium/.npi-system/modules/$module.raw" "/run/npi/ram/$module.raw" || return 1
            (cd /run/npi/ram && sha256sum -c "/run/npi/medium/.npi-system/modules/$module.sha256") || return 1
            ln -s "/run/npi/ram/$module.raw" "/run/extensions/$module.raw" || return 1
        done < /run/npi/modules
    else
        btrfs subvolume create /run/npi/overlay/state || return 1
        mkdir /run/npi/overlay/state/upper /run/npi/overlay/state/work || return 1
    fi
    mount -t squashfs -o loop,ro /run/npi/ram/core.squashfs /run/npi/ram/lower || return 1
    mount -t overlay overlay -o lowerdir=/run/npi/ram/lower,upperdir=/run/npi/overlay/state/upper,workdir=/run/npi/overlay/state/work,index=off,metacopy=off,redirect_dir=off "$newroot" || return 1
    mkdir -p "$newroot/run" "$newroot/dev" "$newroot/proc" "$newroot/sys" "$newroot/tmp" "$newroot/boot" || return 1
    umount /run/npi/medium || return 1
    cryptsetup close omproot || return 1
    printf '%s\n' "$budget" > /run/npi/ram/budget
    touch /run/npi/ram-root
}
