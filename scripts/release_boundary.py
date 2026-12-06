"""Reject private runtime paths before writing release archives."""
from pathlib import PurePosixPath

PRIVATE_DIRS = frozenset({'.secrets', 'secrets', 'credentials', 'profiles', 'user-data',
                          'session-data', '.codex-home', '.yunshu', 'logs', 'backups', 'node_modules'})
PRIVATE_FILES = frozenset({'config.local.json', 'accounts.json', 'credentials.json', 'tokens.json'})
PRIVATE_SUFFIXES = frozenset({'.sqlite', '.sqlite3', '.db', '.sqlite-wal', '.sqlite-shm',
                              '.pem', '.pfx', '.key', '.log'})


def check_release_name(name):
    path = PurePosixPath(name.lower())
    if (path.is_absolute() or not path.parts or '..' in path.parts or '\\' in name or ':' in name
            or any(part in PRIVATE_DIRS for part in path.parts)
            or path.name in PRIVATE_FILES
            or (path.name.startswith('.env') and path.name not in {'.env.example', '.env.template'})
            or path.suffix in PRIVATE_SUFFIXES):
        # Do not print the offending path: local names can contain account identifiers.
        raise ValueError('Private or invalid path in release inputs; remove it from the build tree')


def release_files(root):
    for source in root.rglob('*'):
        if source.is_symlink() or getattr(source, 'is_junction', lambda: False)():
            raise ValueError('Linked path in release inputs')
        if source.is_file():
            name = source.relative_to(root).as_posix()
            check_release_name(name)
            yield name, source
