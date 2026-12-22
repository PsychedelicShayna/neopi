#!/usr/bin/bash
build() {
    add_module overlay
    add_module squashfs
    add_module loop
    add_module btrfs
    add_binary /usr/bin/btrfs
    add_binary /usr/bin/mkfs.btrfs
    add_binary /usr/bin/truncate
    add_binary /usr/bin/stat
    add_binary /usr/bin/awk
    add_binary /usr/bin/tar
    add_binary /usr/bin/zstd
    add_binary /usr/bin/sha256sum
    add_binary /usr/bin/cryptsetup
    add_runscript
}
help() {
    echo 'Load the encrypted portable root into bounded, non-swappable RAM and close its backing device.'
}
