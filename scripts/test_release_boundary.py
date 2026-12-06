import tempfile
import unittest
from pathlib import Path
from build import bundle, pack


class ReleaseBoundaryTest(unittest.TestCase):
    def test_archives_reject_private_inputs_without_replacing_release(self):
        for name in ('.env.local', 'Profiles/alice/prefs.json', 'nested/accounts.json',
                     'session.sqlite-wal', 'logs/recent.txt'):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as temp:
                root = Path(temp) / 'inputs'
                private_file = root / name
                private_file.parent.mkdir(parents=True)
                private_file.write_text('synthetic-user-data', encoding='utf8')
                output = root.parent / 'release'
                output.write_bytes(b'previous release')
                for build in (lambda: pack(root, output, {}), lambda: bundle(root, output)):
                    with self.assertRaises(ValueError):
                        build()
                    self.assertEqual(output.read_bytes(), b'previous release')

    def test_templates_and_program_files_can_ship(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'inputs'
            root.mkdir()
            (root / '.env.example').touch()
            (root / 'index.mjs').touch()
            pack(root, root.parent / 'test.tgz', {})
            bundle(root, root.parent / 'test.zip')

    def test_unlisted_ordinary_names_cannot_ship(self):
        from build import verify_release_tree
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            folder=root/'packages/desktop/config'
            folder.mkdir(parents=True)
            (folder/'model.json').write_text('synthetic',encoding='utf8')
            with self.assertRaisesRegex(ValueError,'Unlisted'):
                verify_release_tree(root,'packages/desktop',set())

    def test_listed_united_dependency_must_exist_before_packaging(self):
        from build import verify_release_tree
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            relative = 'packages/united'
            package = root / relative
            package.mkdir(parents=True)
            entry = package / 'role-flow.mjs'
            entry.write_text("import './role-lease.mjs';\n", encoding='utf8')
            lease = package / 'role-lease.mjs'
            lease.write_text("export const lease = true;\n", encoding='utf8')
            approved = {relative + '/role-flow.mjs', relative + '/role-lease.mjs',
                        'packages/desktop/index.mjs'}
            verify_release_tree(root, relative, approved)
            lease.unlink()
            with self.assertRaisesRegex(ValueError, r'Missing .*packages/united/role-lease\.mjs'):
                verify_release_tree(root, relative, approved)

    def test_extras_are_checked(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with self.assertRaises(ValueError):
                pack(root, root / 'test.tgz', {'../credentials.json': root / 'unused'})


if __name__ == '__main__':
    unittest.main()
