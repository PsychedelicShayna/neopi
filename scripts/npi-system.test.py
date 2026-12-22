#!/usr/bin/python3
"""Unprivileged Store transaction tests; filesystem/boot behavior lives in VM probes."""
import importlib.util
import multiprocessing
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('npi_system', Path(__file__).with_name('npi-system.py'))
system = importlib.util.module_from_spec(spec)
spec.loader.exec_module(system)


def produce(payload):
    def write(stage):
        (stage / 'root.btrfs.zst').write_bytes(payload)
    return write


def interrupted_save(directory, ready):
    def pause(stage):
        (stage / 'root.btrfs.zst').write_bytes(b'uncommitted-new-state')
        ready.send(True)
        ready.recv()
    system.Store(directory, 1024).commit(pause, {'recovery'})


class PersistenceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='npi-store-test-')
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.store = system.Store(self.directory, 1024)

    def test_commit_publishes_complete_content_and_keeps_one_fallback(self):
        first = self.store.commit(produce(b'first-session-and-config'), set())
        second = self.store.commit(produce(b'second-session-and-config'), {'network', 'recovery'})
        self.assertEqual(self.store.current(), second)
        self.assertEqual((self.directory / 'current').read_text().splitlines(), [second, first])
        self.assertEqual((self.directory / second / 'root.btrfs.zst').read_bytes(), b'second-session-and-config')
        self.assertEqual((self.directory / second / 'modules').read_text(), 'network\nrecovery\n')
        third = self.store.commit(produce(b'third'), set())
        self.assertEqual(self.store.current(), third)
        self.assertTrue((self.directory / second).exists())
        self.assertFalse((self.directory / first).exists())

    def test_bound_failure_keeps_old_pointer_and_every_old_byte(self):
        first = self.store.commit(produce(b'complete-history'), set())
        with self.assertRaisesRegex(ValueError, 'no state was pruned'):
            self.store.commit(produce(b'x' * 1025), set())
        self.assertEqual(self.store.current(), first)
        self.assertEqual((self.directory / first / 'root.btrfs.zst').read_bytes(), b'complete-history')
        second = self.store.commit(produce(b'retry'), set())
        self.assertEqual(self.store.current(), second)
        self.assertFalse(list(self.directory.glob('.pending-*')))

    def test_killed_producer_cannot_publish_and_next_save_recovers_debris(self):
        first = self.store.commit(produce(b'durable-state'), set())
        parent, child = multiprocessing.Pipe()
        process = multiprocessing.Process(target=interrupted_save, args=(self.directory, child))
        process.start()
        try:
            self.assertTrue(parent.poll(10), 'producer never reached its staged-write barrier')
            self.assertTrue(parent.recv())
            process.kill()
            process.join(10)
            self.assertFalse(process.is_alive())
            self.assertEqual(self.store.current(), first)
            self.assertEqual((self.directory / first / 'root.btrfs.zst').read_bytes(), b'durable-state')
            self.assertTrue(list(self.directory.glob('.pending-*')))
            self.store.commit(produce(b'recovered'), set())
            self.assertFalse(list(self.directory.glob('.pending-*')))
        finally:
            if process.is_alive():
                process.kill()
                process.join()
            parent.close()
            child.close()

    def test_corrupt_generation_is_not_silently_loaded_or_overwritten(self):
        first = self.store.commit(produce(b'durable-state'), set())
        (self.directory / first / 'root.btrfs.zst').write_bytes(b'corrupted')
        with self.assertRaisesRegex(ValueError, 'checksum failed'):
            self.store.current()
        with self.assertRaisesRegex(ValueError, 'checksum failed'):
            self.store.commit(produce(b'replacement'), set())
        self.assertEqual((self.directory / 'current').read_text().strip(), first)

    def test_explicit_recovery_validates_fallback_before_replacing_corrupt_current(self):
        first = self.store.commit(produce(b'fallback'), set())
        second = self.store.commit(produce(b'newer'), set())
        (self.directory / second / 'root.btrfs.zst').write_bytes(b'corrupt')
        self.assertEqual(self.store.recover_previous(), first)
        self.assertEqual(self.store.current(), first)
        self.assertTrue((self.directory / second).exists())
        third = self.store.commit(produce(b'recovered-work'), set())
        self.assertEqual(self.store.current(), third)

    def test_corrupt_fallback_cannot_replace_current(self):
        first = self.store.commit(produce(b'fallback'), set())
        second = self.store.commit(produce(b'newer'), set())
        (self.directory / first / 'root.btrfs.zst').write_bytes(b'corrupt')
        with self.assertRaisesRegex(ValueError, 'checksum failed'):
            self.store.recover_previous()
        self.assertEqual(self.store.current(), second)

    def test_invalid_pointer_cannot_escape_store(self):
        (self.directory / 'current').write_text('../elsewhere\n')
        with self.assertRaisesRegex(ValueError, 'Invalid persistence pointer'):
            self.store.current()

    def test_producer_failure_never_advances_pointer(self):
        first = self.store.commit(produce(b'durable-state'), set())
        def fail(stage):
            with (stage / 'missing-parent' / 'root.btrfs.zst').open('wb'):
                pass
        with self.assertRaises(FileNotFoundError):
            self.store.commit(fail, set())
        self.assertEqual(self.store.current(), first)

    def test_pointer_publication_failure_preserves_previous_generation(self):
        first = self.store.commit(produce(b'previous-work'), set())
        second = self.store.commit(produce(b'current-work'), set())
        replace = Path.replace

        def fail_at_pointer(source, target):
            if target == self.directory / 'current':
                raise OSError('simulated interruption at commit point')
            return replace(source, target)

        with patch.object(Path, 'replace', fail_at_pointer):
            with self.assertRaisesRegex(OSError, 'interruption at commit point'):
                self.store.commit(produce(b'interrupted-work'), set())
        self.assertEqual(self.store.current(), second)
        self.assertEqual(self.store.recover_previous(), first)


if __name__ == '__main__':
    unittest.main()
