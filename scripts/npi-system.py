#!/usr/bin/python3
"""Portable RAM-system control. Durable state changes only through Store.commit."""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import uuid

RUNTIME = Path('/run/npi')
CONFIG = Path('/etc/npi-system.json')
GENERATION = re.compile(r'generation-[0-9a-f]{32}\Z')
MODULES = {'recovery', 'network', 'filesystems', 'development'}


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def digest(path):
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def durable_file(path, data):
    with path.open('xb') as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())


class Store:
    """Immutable generations, with one atomic commit pointer and one fallback.

    The caller owns the exclusive store lock and quiesces managed-state writers.
    No old generation is mutated. A failed or interrupted save leaves current
    unchanged; a fully committed generation is authoritative even if cleanup
    was interrupted. Cleanup retains current and previous, never prunes files
    within either snapshot.
    """
    def __init__(self, directory, limit):
        self.directory = Path(directory)
        self.limit = limit

    def pointers(self):
        pointer = self.directory / 'current'
        try:
            names = pointer.read_text().splitlines()
        except FileNotFoundError:
            return None, None
        if len(names) not in (1, 2):
            raise ValueError('Invalid persistence pointer')
        return names[0], names[1] if len(names) == 2 else None

    def publish(self, name, previous=None):
        temporary = self.directory / ('.pointer-' + uuid.uuid4().hex)
        names = (name, previous) if previous else (name,)
        durable_file(temporary, ''.join(value + '\n' for value in names).encode())
        temporary.replace(self.directory / 'current')
        sync_dir(self.directory)

    def current(self):
        name, _ = self.pointers()
        if name is None:
            return None
        if not GENERATION.fullmatch(name):
            raise ValueError('Invalid persistence pointer; explicit recovery required')
        self.validate(self.directory / name)
        return name

    def recover_previous(self):
        _, name = self.pointers()
        if name is None or not GENERATION.fullmatch(name):
            raise ValueError('No valid previous persistence pointer')
        self.validate(self.directory / name)
        self.publish(name)
        return name

    @staticmethod
    def validate(directory):
        manifest = json.loads((directory / 'manifest.json').read_text())
        if manifest.get('version') != 2 or set(manifest.get('files', {})) != {'root.btrfs.zst', 'modules'}:
            raise ValueError('Invalid persistence manifest')
        for name, expected in manifest['files'].items():
            file = directory / name
            if not file.is_file() or file.is_symlink() or digest(file) != expected:
                raise ValueError(f'Persistence checksum failed: {name}')
        selected = (directory / 'modules').read_text().splitlines()
        if len(selected) != len(set(selected)) or not set(selected) <= MODULES:
            raise ValueError('Invalid persisted module selection')
        return manifest

    def collect(self, keep):
        for entry in self.directory.iterdir():
            if entry.name in keep:
                continue
            if GENERATION.fullmatch(entry.name) or re.fullmatch(r'\.pending-[0-9a-f]{32}', entry.name):
                if entry.is_dir() and not entry.is_symlink():
                    shutil.rmtree(entry)
            elif re.fullmatch(r'\.pointer-[0-9a-f]{32}', entry.name):
                entry.unlink()
        sync_dir(self.directory)

    def commit(self, producer, selected):
        if not set(selected) <= MODULES:
            raise ValueError('Invalid module selection; nothing committed')
        old = self.current()
        # Reclaim only unreachable transaction debris; preserve the fallback.
        _, fallback = self.pointers()
        self.collect({old, fallback})
        name = 'generation-' + uuid.uuid4().hex
        pending = self.directory / ('.pending-' + name.removeprefix('generation-'))
        pending.mkdir(mode=0o700)
        producer(pending)
        durable_file(pending / 'modules', ''.join(f'{name}\n' for name in sorted(selected)).encode())
        files = {name: digest(pending / name) for name in ('root.btrfs.zst', 'modules')}
        size = sum((pending / name).stat().st_size for name in files)
        if size > self.limit:
            raise ValueError(f'State requires {size} bytes; persistence bound is {self.limit}; no state was pruned')
        durable_file(pending / 'manifest.json', json.dumps({'version': 2, 'files': files, 'bytes': size}).encode())
        # initramfs uses the same immutable payloads without needing Python.
        durable_file(pending / 'SHA256SUMS', ''.join(f'{sha}  {name}\n' for name, sha in files.items()).encode())
        with (pending / 'root.btrfs.zst').open('rb') as source:
            os.fsync(source.fileno())
        sync_dir(pending)
        pending.rename(self.directory / name)
        sync_dir(self.directory)
        # Replacing both names together keeps the prior fallback reachable
        # even if power is lost at the commit point.
        self.publish(name, old)
        try:
            self.collect({name, old})
        except OSError as error:
            print(f'npi-system: saved; cleanup deferred: {error}', file=sys.stderr)
        return name


def archive(source, destination, limit):
    """Stream a stable readonly subvolume; bound compressed output in flight."""
    sender = subprocess.Popen(['btrfs', 'send', str(source)], stdout=subprocess.PIPE)
    compressor = None
    size = 0
    try:
        compressor = subprocess.Popen(['zstd', '-q', '-T1', '-c'], stdin=sender.stdout, stdout=subprocess.PIPE)
        sender.stdout.close()
        with destination.open('xb') as output:
            while chunk := compressor.stdout.read(1024 * 1024):
                size += len(chunk)
                if size > limit:
                    raise ValueError('Persistence bound exceeded; no state was pruned or committed')
                output.write(chunk)
            output.flush()
            os.fsync(output.fileno())
        if compressor.wait() != 0 or sender.wait() != 0:
            raise RuntimeError('Snapshot stream failed; nothing committed')
    finally:
        sender.stdout.close()
        if compressor is not None:
            compressor.stdout.close()
        for process in (compressor, sender):
            if process is not None and process.poll() is None:
                process.terminate()
        for process in (compressor, sender):
            if process is not None:
                process.wait()


@contextlib.contextmanager
def backing(config, writable):
    mount = RUNTIME / 'store'
    mount.mkdir(mode=0o700, exist_ok=True)
    mapper = '/dev/mapper/npi-persistence'
    run('cryptsetup', 'open', '--type', 'luks', '/dev/disk/by-uuid/' + config['luksUuid'], 'npi-persistence')
    mounted = False
    try:
        run('mount', '-t', 'ext4', '-o', 'rw' if writable else 'ro', mapper, str(mount))
        mounted = True
        store = mount / '.npi-system'
        if (store / 'build-id').read_text().strip() != config['buildId']:
            raise ValueError('Backing system build differs; refusing state or module mixing')
        yield store
    finally:
        if mounted:
            run('umount', str(mount))
        run('cryptsetup', 'close', 'npi-persistence')


def cleanup_backing():
    # ExecStopPost also runs when SIGKILL prevented the context manager's
    # finally block. The RAM-root guard and operation lock apply here too.
    mount = RUNTIME / 'store'
    if os.path.ismount(mount):
        run('umount', str(mount))
    if Path('/dev/mapper/npi-persistence').exists():
        run('cryptsetup', 'close', 'npi-persistence')


def selected_modules():
    file = RUNTIME / 'modules'
    return set(file.read_text().splitlines()) if file.exists() else set()


def save(config):
    # Snapshot the entire overlay state atomically. This is crash consistency,
    # not a claim that unrelated applications have flushed their own buffers.
    # The wrapper stops its owned service and descendants before requesting save.
    overlay = RUNTIME / 'overlay'
    # A killed saver may leave a readonly candidate pinning COW pages. It is
    # outside the live state and never authoritative; the operation lock makes
    # reclaiming only these transient candidates safe before another attempt.
    for entry in overlay.iterdir():
        if re.fullmatch(r'save-[0-9a-f]{32}', entry.name):
            run('btrfs', 'subvolume', 'delete', str(entry))
    run('btrfs', 'subvolume', 'sync', str(overlay))
    run('fstrim', str(overlay))
    snapshot = overlay / ('save-' + uuid.uuid4().hex)
    with backing(config, True) as directory:
        run('btrfs', 'subvolume', 'snapshot', '-r', str(overlay / 'state'), str(snapshot))
        try:
            store = Store(directory, config['stateLimitBytes'])
            def produce(stage):
                archive(snapshot, stage / 'root.btrfs.zst', config['stateLimitBytes'])
            name = store.commit(produce, selected_modules())
            print('Committed ' + name + ' (whole-root crash-consistent snapshot)', flush=True)
        finally:
            run('btrfs', 'subvolume', 'delete', str(snapshot))
            run('btrfs', 'subvolume', 'sync', str(overlay))
            run('fstrim', str(overlay))


def load_modules(config, names):
    if not names or not set(names) <= MODULES or len(names) != len(set(names)):
        raise ValueError('Select one or more of: ' + ', '.join(sorted(MODULES)))
    extension_dir = Path('/run/extensions')
    extension_dir.mkdir(exist_ok=True)
    # Refresh briefly removes existing extensions. Forbid that operation while
    # any extension has been activated, rather than guessing which tools use it.
    if selected_modules() or any(extension_dir.iterdir()):
        raise ValueError('Modules already activated; choose the complete set together on a fresh boot (no live refresh)')
    staged = []
    with backing(config, False) as store:
        try:
            for name in names:
                destination = RUNTIME / 'ram' / (name + '.raw')
                staged.append(destination)
                shutil.copyfile(store / 'modules' / (name + '.raw'), destination)
                if digest(destination) != config['modules'][name]:
                    raise ValueError('Module checksum mismatch: ' + name)
            for file in staged:
                (extension_dir / file.name).symlink_to(file)
            run('systemd-sysext', 'merge')
            status = json.loads(run('systemd-sysext', 'status', '--json=short', capture_output=True, text=True).stdout)
            usr = next((row for row in status if row['hierarchy'] == '/usr'), None)
            extensions = usr['extensions'] if usr else []
            if isinstance(extensions, str):
                extensions = re.split(r'[,\s]+', extensions)
            if set(extensions) != set(names):
                raise RuntimeError('systemd-sysext did not activate the complete requested module set')
        except BaseException:
            # A merge can fail after installing one hierarchy. Keep the RAM
            # images pinned unless unmerge succeeds; never remove live backing.
            if any(extension_dir.iterdir()):
                run('systemd-sysext', 'unmerge')
            for file in staged:
                (extension_dir / file.name).unlink(missing_ok=True)
                file.unlink(missing_ok=True)
            raise
    (RUNTIME / 'modules').write_text(''.join(name + '\n' for name in sorted(names)))
    print('Selected modules are RAM-resident; encrypted backing is closed. Selection is not durable until save.')


def main():
    if os.geteuid() != 0:
        raise ValueError('Run with sudo; the backing storage remains encrypted')
    if not (RUNTIME / 'ram-root').exists():
        raise ValueError('Not booted as a full RAM system')
    config = json.loads(CONFIG.read_text())
    if len(sys.argv) < 2:
        raise ValueError('Commands: save, modules NAME..., recover-previous, discard-and-reboot, status')
    command, *args = sys.argv[1:]
    if command == 'save':
        # A bounded system service survives terminal cancellation long enough
        # for systemd to terminate its entire producer pipeline. Never freeze
        # login sessions: the terminal and live RAM root remain usable.
        run('systemd-run', '--wait', '--pty', '--collect', '--service-type=exec',
            '--unit=npi-persistence', '--property=RuntimeMaxSec=5min',
            '--property=TimeoutStopSec=30s', '--property=KillMode=control-group',
            '--property=ExecStopPost=/usr/local/libexec/npi-system _cleanup',
            '/usr/local/libexec/npi-system', '_save')
        return
    with (RUNTIME / 'operation.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if command == '_save':
            save(config)
        elif command == '_cleanup':
            cleanup_backing()
        elif command == 'modules':
            load_modules(config, args)
        elif command == 'recover-previous':
            with backing(config, True) as directory:
                name = Store(directory, config['stateLimitBytes']).recover_previous()
            print('Selected durable fallback ' + name + '; RAM is unchanged. Reboot without saving to load it.')
        elif command == 'discard-and-reboot':
            run('systemctl', 'reboot')
        elif command == 'status':
            print(json.dumps({'root': 'RAM', 'modules': sorted(selected_modules()), 'persistence': 'explicit',
                              'ramBudgetBytes': int((RUNTIME / 'ram/budget').read_text())}))
        else:
            raise ValueError('Commands: save, modules NAME..., recover-previous, discard-and-reboot, status')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print('npi-system: ' + str(error), file=sys.stderr)
        sys.exit(1)
