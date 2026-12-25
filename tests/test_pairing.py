import tempfile
import unittest
from pathlib import Path

from deploy.provision import provision
from outbox import Outbox, paired_markers


class PairingTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.state = Path(temporary.name).resolve()
        self.clients = self.state / 'clients'
        self.a, self.b = [provision(self.state) for _ in range(2)]

    def test_private_credentials_and_independent_markers(self):
        markers = paired_markers(self.state)
        self.assertEqual(set(markers), {self.a, self.b})
        self.assertNotEqual(markers[self.a], markers[self.b])
        keys = set()
        for owner in markers:
            key = self.clients / owner / 'receiver.key'
            self.assertEqual(key.stat().st_mode & 0o777, 0o600)
            self.assertEqual(key.parent.stat().st_mode & 0o777, 0o700)
            self.assertRegex(key.read_text().strip(), '^[a-f0-9]{64}$')
            keys.add(key.read_text())
        self.assertEqual(len(keys), 2)

    def test_reject_invalid_and_reused_markers(self):
        target = self.clients / self.b / 'instance'
        for value in ('invalid', (self.clients / self.a / 'instance').read_text()):
            target.write_text(value)
            with self.assertRaises(ValueError):
                paired_markers(self.state)
        self.clients.chmod(0o755)
        with self.assertRaises(ValueError):
            provision(self.state)

    def test_two_queues_cannot_receive_or_ack_each_others_output(self):
        root = self.state / 'output'
        queues = [Outbox(root, self.clients / owner / 'outbox.sqlite3', owner)
                  for owner in (self.a, self.b)]
        self.assertTrue(root.is_dir())
        for owner, queue in zip((self.a, self.b), queues):
            file = root / 'wici-client' / owner / 'same.png'
            file.parent.mkdir(parents=True)
            file.write_bytes(owner.encode())
            queue._register(owner, file.relative_to(root), file)
        for queue, other in (queues, queues[::-1]):
            item, = queue.pending()
            self.assertIsNone(other.file(item['id']))
            self.assertFalse(other.acknowledge(item['id'], item['sha256']))
            self.assertEqual(queue.pending(), [item])

    def test_unsafe_marker(self):
        target = self.clients / self.a / 'instance'
        target.unlink()
        with self.assertRaises(ValueError):
            paired_markers(self.state)
        target.symlink_to(self.clients / self.b / 'instance')
        with self.assertRaises(ValueError):
            paired_markers(self.state)

    def test_ignore_incomplete_staging_directory(self):
        (self.clients / 'staging').mkdir()
        self.assertEqual(len(paired_markers(self.state)), 2)

    def test_operator_preflight_rejects_unsafe_credentials(self):
        from deploy.provision import check
        self.assertEqual(check(self.state), 2)
        key = self.clients / self.a / 'receiver.key'
        key.chmod(0o644)
        with self.assertRaises(ValueError):
            check(self.state)
        key.chmod(0o600)
        key.write_text('invalid')
        with self.assertRaises(ValueError):
            check(self.state)
        other = self.clients / self.b / 'receiver.key'
        key.write_bytes(other.read_bytes())
        with self.assertRaises(ValueError):
            check(self.state)
        key.unlink()
        key.symlink_to(other)
        with self.assertRaises(ValueError):
            check(self.state)

    def test_preflight_prints_count_only_and_never_provisions(self):
        import io
        from contextlib import redirect_stdout
        from deploy.provision import main
        output = io.StringIO()
        with redirect_stdout(output):
            main(['--check', str(self.state)])
        self.assertEqual(output.getvalue(), '2\n')
        self.assertEqual(set(paired_markers(self.state)), {self.a, self.b})
        (self.clients / self.a).chmod(0o755)
        with self.assertRaises(ValueError):
            main(['--check', str(self.state)])
        self.clients.chmod(0o755)
        with self.assertRaises(ValueError):
            main(['--check', str(self.state)])
