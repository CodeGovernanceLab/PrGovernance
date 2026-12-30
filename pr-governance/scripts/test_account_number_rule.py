#!/usr/bin/env python3
"""The shared rules find broker account numbers, block new ones and only count old ones."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import secret_scan  # noqa: E402

BINARY = os.environ.get('GITLEAKS_BIN', 'gitleaks')
RULE = 'ibkr-account-number'
DIGITS = '7391' + '5264'  # joined at run time, so this file has no finding itself


class AccountNumberRuleTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.source = self.root / 'repository'
        self.source.mkdir()

    def git(self, *arguments):
        return subprocess.run(['git', '-C', str(self.source), *arguments], check=True,
                              capture_output=True, text=True).stdout.strip()

    def commit(self, text):
        (self.source / 'note.py').write_text(text)
        self.git('add', '.')
        self.git('-c', 'user.name=Synthetic Test', '-c', 'user.email=fixture@example.invalid',
                 'commit', '--quiet', '-m', 'test: fixture')
        return self.git('rev-parse', 'HEAD')

    def rules(self, text):
        (self.source / 'note.py').write_text(text)
        return [row['RuleID'] for row in secret_scan.scan(BINARY, 'dir', self.source, self.root / 'report.json')]

    def test_finds_real_shapes(self):
        for prefix in ('U', 'DU', 'F', 'DF', 'I'):
            with self.subTest(prefix=prefix):
                self.assertEqual(self.rules(f'# account {prefix}{DIGITS}\n'), [RULE])

    def test_ignores_examples_and_other_identifiers(self):
        for text in ('U00000001', 'DU1234567', 'U5555555', f'XU{DIGITS}', f'U{DIGITS}0', f'u{DIGITS}', DIGITS):
            with self.subTest(text=text):
                self.assertEqual(self.rules(f'# account {text}\n'), [])

    def test_blocks_a_new_commit_but_only_counts_an_old_one(self):
        self.git('init', '--quiet', '-b', 'main')
        base = self.commit('clean\n')
        head = self.commit(f'# account U{DIGITS}\n')
        self.commit('clean again\n')
        self.assertEqual(secret_scan.range_scan(BINARY, base, head, self.source), 1)
        baseline, summary = self.root / 'baseline.json', self.root / 'summary.json'
        baseline.write_text('[]')
        self.assertEqual(secret_scan.history(BINARY, baseline, summary, root=self.source), 0)
        self.assertEqual(json.loads(summary.read_text()), {'new_findings': 1, 'by_rule': {RULE: 1}})


if __name__ == '__main__':
    unittest.main()
