import subprocess
import tempfile
import unittest
from pathlib import Path

from complexity_ratchet import (
    evaluate_complexity_ratchet,
    extract_function_complexities,
    main as complexity_main,
)


class ComplexityRatchetTests(unittest.TestCase):
    def test_extracts_mccabe_complexity_without_double_counting_nested_defs(self):
        source = """
class Service:
    async def handle(self, items, flag_a, flag_b):
        def helper(x):
            if x > 0:
                return x
            return 0

        total = 0
        for item in items:
            if flag_a and flag_b:
                total += helper(item)
            elif item > 10:
                total += 1
        cleaned = [x for x in items if x > 0]
        try:
            return total if cleaned else 0
        except ValueError:
            return -1
"""
        scores = extract_function_complexities(source)
        # helper: base(1) + if(1) = 2
        self.assertEqual(scores["Service.handle.helper"], 2)
        # handle: base(1) + for(1) + if(1) + and(1) + elif(1) + comp_if(1) + ifexp(1) + except(1) = 8
        self.assertEqual(scores["Service.handle"], 8)

    def test_match_case_counts_non_wildcard_cases(self):
        source = """
def route(cmd):
    match cmd:
        case "a":
            return 1
        case "b" if True:
            return 2
        case _:
            return 0
"""
        scores = extract_function_complexities(source)
        # base(1) + 2 non-wildcard cases = 3
        self.assertEqual(scores["route"], 3)

    def test_evaluate_complexity_ratchet_rules(self):
        self.assertEqual(
            evaluate_complexity_ratchet(
                entries=[("src/app.py", "ok", None, 15)],
                max_complexity=15,
            ),
            [],
        )

        new_fail = evaluate_complexity_ratchet(
            entries=[("src/app.py", "too_complex", None, 16)],
            max_complexity=15,
        )
        self.assertEqual(len(new_fail), 1)
        self.assertIn("NEW FUNCTION TOO COMPLEX", new_fail[0])

        crossed = evaluate_complexity_ratchet(
            entries=[("src/app.py", "grew_over", 12, 16)],
            max_complexity=15,
        )
        self.assertEqual(len(crossed), 1)
        self.assertIn("CROSSED COMPLEXITY LIMIT", crossed[0])

        ratchet_fail = evaluate_complexity_ratchet(
            entries=[("src/app.py", "legacy_monster", 22, 24)],
            max_complexity=15,
        )
        self.assertEqual(len(ratchet_fail), 1)
        self.assertIn("COMPLEXITY RATCHET VIOLATION", ratchet_fail[0])

        ratchet_ok = evaluate_complexity_ratchet(
            entries=[
                ("src/app.py", "legacy_same", 22, 22),
                ("src/app.py", "legacy_shrank", 22, 19),
                ("vendor/lib.py", "ignored", None, 40),
            ],
            max_complexity=15,
        )
        self.assertEqual(ratchet_ok, [])

    def test_cli_end_to_end_on_git_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            subprocess.run(["git", "init"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True, capture_output=True)

            target = repo / "app.py"
            target.write_text(
                "def simple(x):\n"
                "    if x:\n"
                "        return 1\n"
                "    return 0\n",
                encoding="utf-8",
            )
            subprocess.run(["git", "add", "app.py"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "base"], cwd=repo, check=True, capture_output=True)
            base_sha = subprocess.run(
                ["git", "rev-parse", "HEAD"], cwd=repo, check=True, capture_output=True, text=True
            ).stdout.strip()

            # Add an overly complex function (limit 3 for test)
            target.write_text(
                "def simple(x):\n"
                "    if x:\n"
                "        return 1\n"
                "    return 0\n\n"
                "def complex_fn(a, b, c):\n"
                "    if a:\n"
                "        return 1\n"
                "    if b:\n"
                "        return 2\n"
                "    if c:\n"
                "        return 3\n"
                "    return 0\n",
                encoding="utf-8",
            )
            subprocess.run(["git", "add", "app.py"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "head"], cwd=repo, check=True, capture_output=True)
            head_sha = subprocess.run(
                ["git", "rev-parse", "HEAD"], cwd=repo, check=True, capture_output=True, text=True
            ).stdout.strip()

            self.assertEqual(
                complexity_main(["--repo", str(repo), "--base-ref", base_sha, "--head-ref", head_sha, "--max-complexity", "3"]),
                1,
            )
            self.assertEqual(
                complexity_main(["--repo", str(repo), "--base-ref", base_sha, "--head-ref", head_sha, "--max-complexity", "5"]),
                0,
            )


if __name__ == "__main__":
    unittest.main()
