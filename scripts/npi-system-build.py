#!/usr/bin/python3
"""Build matching core and sysext images from one installed Arch package set."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def output(*args):
    return subprocess.check_output(args, text=True).splitlines()


def closure(packages):
    result = set()
    for package in packages:
        result.update(output('pactree', '--unique', '--linear', package))
    # pactree prints dependencies as requested (e.g. libcrypt.so=2-64).
    # Resolve them to owning package names before subtracting the core set.
    return set(output('pacman', '-Qq', *sorted(result)))


def files(packages):
    result = set()
    if not packages:
        return result
    for entry in output('pacman', '-Qlq', *sorted(packages)):
        file = Path(entry)
        if file.is_symlink() or file.is_file():
            result.add(entry.lstrip('/'))
    return result


def sha256(file):
    with file.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def squash(source, destination, excludes=None):
    command = ['mksquashfs', str(source), str(destination), '-noappend', '-comp', 'zstd',
               '-processors', '2', '-no-progress', '-no-recovery']
    if excludes:
        command.extend(['-ef', str(excludes)])
    subprocess.run(command, check=True)


def fsync(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def main():
    config_path = Path('/etc/npi-system.json')
    config = json.loads(config_path.read_text())
    build_id = hashlib.sha256(('\n'.join(output('pacman', '-Q')) + config['binarySha256']).encode()).hexdigest()
    config['buildId'] = build_id
    core = closure(config.pop('corePackages'))
    groups = config.pop('modulePackages')
    excluded = set()
    config['modules'] = {}
    # Arch is rolling-release; bind every extension to this exact package set,
    # not merely ID=arch (which would allow incompatible dependency versions).
    release = Path('/usr/lib/os-release')
    release_lines = [line for line in release.read_text().splitlines() if not line.startswith('SYSEXT_LEVEL=')]
    release.write_text('\n'.join(release_lines + ['SYSEXT_LEVEL=' + build_id]) + '\n')
    with tempfile.TemporaryDirectory(prefix='npi-images-', dir='/var/tmp') as temporary:
        scratch = Path(temporary)
        store = scratch / 'store'
        store.mkdir(mode=0o700)
        modules = store / 'modules'
        modules.mkdir()
        for name, packages in groups.items():
            owned = files(closure(packages) - core)
            selected = {file for file in owned if file.startswith(('usr/', 'opt/'))}
            # All /etc defaults and /var support data stay in core. No package
            # scripts run on module activation; they already ran in this build.
            excluded.update(selected)
            tree = scratch / name
            tree.mkdir()
            listing = scratch / (name + '.files')
            listing.write_bytes(b'\0'.join(file.encode() for file in sorted(selected)) + b'\0')
            subprocess.run(['rsync', '-aHAX', '--numeric-ids', '--relative', '--from0',
                            '--files-from=' + str(listing), '/', str(tree)], check=True)
            metadata = tree / ('usr/lib/extension-release.d/extension-release.' + name)
            metadata.parent.mkdir(parents=True, exist_ok=True)
            metadata.write_text('ID=arch\nSYSEXT_LEVEL=' + build_id + '\nARCHITECTURE=x86-64\n')
            image = modules / (name + '.raw')
            squash(tree, image)
            checksum = sha256(image)
            config['modules'][name] = checksum
            (modules / (name + '.sha256')).write_text(checksum + '  ' + name + '.raw\n')
            shutil.rmtree(tree)
        config_path.write_text(json.dumps(config, indent=2) + '\n')
        (store / 'build-id').write_text(build_id + '\n')
        # Never include disk-backed pseudo filesystems, image output, package
        # download cache, or construction scratch in the RAM root.
        excluded.update({'.npi-system', 'boot', 'dev', 'proc', 'sys', 'run', 'tmp', 'var/tmp', 'var/cache/pacman/pkg'})
        excluded.add('usr/local/libexec/npi-system-build')
        exclusions = scratch / 'core.excludes'
        exclusions.write_text(''.join(file + '\n' for file in sorted(excluded)))
        squash(Path('/'), store / 'core.squashfs', exclusions)
        (store / 'core.sha256').write_text(sha256(store / 'core.squashfs') + '  core.squashfs\n')
        for file in store.rglob('*'):
            if file.is_file():
                fsync(file)
        fsync(modules)
        fsync(store)
        store.rename('/.npi-system')
        fsync(Path('/'))
        store = Path('/.npi-system')
        modules = store / 'modules'
        print(json.dumps({'coreBytes': (store / 'core.squashfs').stat().st_size,
                          'moduleBytes': {name: (modules / (name + '.raw')).stat().st_size for name in groups}}))


if __name__ == '__main__':
    main()
