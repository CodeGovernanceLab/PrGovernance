import contextlib
import io
import subprocess
import tempfile
import unittest
from pathlib import Path

import copy_ratchet
import silent_error_ratchet as silent
from ratchet_support import is_test_path, report

BLOCK = "".join(f"    total_{n} = compute_value(source_{n}, factor_{n})\n" for n in range(12))


def copies(base, head, added, min_lines=10):
    return copy_ratchet.new_copies(base, head, {path: set(lines) for path, lines in added.items()}, min_lines)


class CopyRatchetTests(unittest.TestCase):
    def test_new_copy_is_reported_once_with_the_original(self):
        found = copies({"a.py": BLOCK}, {"a.py": BLOCK, "b.py": BLOCK}, {"b.py": range(1, 13)})
        self.assertEqual([(path, line) for path, line, _ in found], [("b.py", 1)])
        self.assertIn("a.py:1", found[0][2])

    def test_two_new_copies_name_the_pair_once(self):
        head = {"a.py": BLOCK, "b.py": BLOCK}
        self.assertEqual(len(copies({}, head, {"a.py": range(1, 13), "b.py": range(1, 13)})), 1)

    def test_moved_code_is_not_a_copy(self):
        self.assertEqual(copies({"a.py": BLOCK}, {"b.py": BLOCK}, {"b.py": range(1, 13)}), [])

    def test_old_copies_and_short_runs_stay_quiet(self):
        both = {"a.py": BLOCK, "b.py": BLOCK}
        self.assertEqual(copies(both, both, {"b.py": [3]}), [])
        short = "".join(BLOCK.splitlines(True)[:9])
        self.assertEqual(copies({"a.py": BLOCK}, {"a.py": BLOCK, "b.py": short}, {"b.py": range(1, 10)}), [])

    def test_imports_comments_and_brackets_do_not_count(self):
        text = "import os\n# note\n)\n\nfrom a import b\nvalue = 1\n"
        self.assertEqual(copy_ratchet.meaningful_lines(text), [(6, "value = 1")])

    def test_copy_inside_one_file(self):
        found = copies({"a.py": BLOCK}, {"a.py": BLOCK + "x = 1\n" + BLOCK}, {"a.py": range(13, 26)})
        self.assertEqual(len(found), 1)


class SilentErrorTests(unittest.TestCase):
    def lines(self, path, source, base="", new=None):
        added = {path: set(range(1, source.count("\n") + 1)) if new is None else set(new)}
        return [line for _path, line, _message in silent.new_silent_handlers([(path, base, source)], added)]

    def test_python_handlers(self):
        body = "try:\n    run()\nexcept {}:\n    {}\n"
        for caught, action in (("Exception", "pass"), ("(ValueError, Exception)", "return_none()"), ("Exception", "x = []")):
            expected = [3] if action == "pass" else []
            self.assertEqual(self.lines("a.py", body.format(caught, action)), expected)
        self.assertEqual(self.lines("a.py", body.format("ValueError", "pass")), [])
        self.assertEqual(self.lines("a.py", body.format("Exception", "pass  # the window may be closed")), [])
        self.assertEqual(self.lines("a.py", "try:\n    run()\nexcept:\n    pass\n"), [3])

    def test_python_returns_and_suppress(self):
        body = "def f():\n    try:\n        run()\n    except Exception:\n        return {}\n"
        for value in ("False", "None", "[]", "{}"):
            self.assertEqual(self.lines("a.py", body.format(value)), [4], value)
        self.assertEqual(self.lines("a.py", body.format("[fallback]")), [])
        self.assertEqual(self.lines("a.py", "with contextlib.suppress(Exception):\n    run()\n"), [1])
        explained = "with suppress(Exception):\n    # The window may be closed.\n    run()\n"
        self.assertEqual(self.lines("a.py", explained), [])
        self.assertEqual(self.lines("a.py", "with suppress(OSError):\n    run()\n"), [])

    def test_empty_catch_in_other_languages(self):
        self.assertEqual(self.lines("a.ts", "try {\n  run()\n} catch (e) {\n}\n"), [3])
        self.assertEqual(self.lines("a.mjs", "try { run() } catch {}\nrun().catch(() => {})\n"), [1, 2])
        self.assertEqual(self.lines("A.java", "try { run(); } catch (IOException e) { /* closed */ }\n"), [])

    def test_typed_languages_only_report_catch_all(self):
        source = "try { run(); } catch (%s e) {}\n"
        for name, expected in (("IOException", []), ("Exception", [1]), ("java.lang.Throwable", [1])):
            self.assertEqual(self.lines("A.java", source % name), expected, name)
        self.assertEqual(self.lines("A.kt", "try { run() } catch (e: Exception) {}\n"), [1])

    def test_catch_in_comments_and_strings_is_no_handler(self):
        for text in ("// catch (e) {}", "/* a\n catch (e) {} */", "const s = 'catch (e) {}';",
                     'const s = "a \\" catch (e) {}";', "const s = `a\ncatch (e) {}`;",
                     "// p.catch(() => {})"):
            self.assertEqual(self.lines("a.ts", text + "\n"), [], text)
        for before in ("const s = 'https://a.example';", "// don't", "/* ` */", 'const s = "/*";'):
            source = before + "\ntry { run(); } catch (e) {}\n"
            self.assertEqual(self.lines("a.ts", source), [2], before)
        for reason in ("// expected", "/* expected */"):
            self.assertEqual(self.lines("a.ts", "try { run(); } catch (e) { %s\n}\n" % reason), [], reason)

    def test_comment_after_the_last_line_of_a_python_handler(self):
        source = "def f():\n    try:\n        run()\n    except Exception:\n        pass\n"
        self.assertEqual(self.lines("a.py", source + "        # the cache is optional\n"), [])
        self.assertEqual(self.lines("a.py", source + "\n        # the cache is optional\n"), [])
        self.assertEqual(self.lines("a.py", source + "    # next step\n    run()\n"), [4])
        self.assertEqual(self.lines("a.py", source + "    run()\n        # late\n"), [4])

    def test_old_and_moved_handlers_stay_quiet(self):
        source = "try:\n    run()\nexcept Exception:\n    pass\n"
        self.assertEqual(self.lines("a.py", "x = 1\n" + source, base=source), [])
        self.assertEqual(silent.new_silent_handlers(
            [("a.py", source, ""), ("b.py", "", source)], {"b.py": {1, 2, 3, 4}}), [])
        self.assertEqual(self.lines("a.py", source + source, base=source, new=[5, 6, 7, 8]), [7])

    def test_editing_around_an_old_handler_stays_quiet(self):
        for path, old in (("a.ts", "const x = 1;\ntry { run(); } catch (e) {}\n"),
                          ("a.py", "try:\n    x = 1\nexcept Exception:\n    pass\n")):
            self.assertEqual(self.lines(path, old.replace("x = 1", "x = 2"), base=old), [])


class CommandTests(unittest.TestCase):
    def test_both_commands_on_a_real_repository(self):
        with tempfile.TemporaryDirectory() as folder:
            repo = Path(folder)

            def git(*args):
                command = ["git", "-C", folder, "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args]
                subprocess.run(command, check=True, capture_output=True)

            git("init", "-q", "-b", "main")
            (repo / "a.py").write_text(BLOCK.replace("    ", ""), encoding="utf-8")
            git("add", "."), git("commit", "-qm", "base"), git("checkout", "-qb", "work")
            (repo / "b.py").write_text(
                BLOCK.replace("    ", "") + "try:\n    run()\nexcept Exception:\n    pass\n", encoding="utf-8")
            git("add", "."), git("commit", "-qm", "copy")
            arguments = ["--repo", folder, "--base-ref", "main", "--head-ref", "work"]
            for module, title in ((copy_ratchet, "Copied code"), (silent, "Silent error")):
                out = io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(module.main([*arguments, "--report-only"]), 0)
                    self.assertEqual(module.main(arguments), 1)
                self.assertIn(f"::warning file=b.py,line={1 if module is copy_ratchet else 15},title={title}::", out.getvalue())

    def test_handler_moved_out_of_a_deleted_file(self):
        with tempfile.TemporaryDirectory() as folder:
            repo = Path(folder)

            def git(*args):
                command = ["git", "-C", folder, "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args]
                subprocess.run(command, check=True, capture_output=True)

            handler = "try:\n    run()\nexcept Exception:\n    pass\n"
            git("init", "-q", "-b", "main")
            (repo / "old.py").write_text("a = 1\n" * 30 + handler, encoding="utf-8")
            (repo / "kept.py").write_text("b = 2\n" * 30, encoding="utf-8")
            git("add", "."), git("commit", "-qm", "base"), git("checkout", "-qb", "work")
            (repo / "old.py").unlink()
            (repo / "kept.py").write_text("b = 2\n" * 30 + handler, encoding="utf-8")
            git("add", "."), git("commit", "-qm", "move")
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(silent.main(["--repo", folder, "--base-ref", "main", "--head-ref", "work"]), 0)

    def test_a_repair_on_the_target_branch_does_not_make_the_old_handler_new(self):
        with tempfile.TemporaryDirectory() as folder:
            repo = Path(folder)

            def commit(text):
                (repo / "a.py").write_text(text, encoding="utf-8")
                for args in (["add", "."], ["commit", "-qm", "x"]):
                    git(*args)

            def git(*args):
                command = ["git", "-C", folder, "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args]
                subprocess.run(command, check=True, capture_output=True)

            old = "x = 1\n\n\ntry:\n    run()\nexcept Exception:\n    pass\n"
            git("init", "-q", "-b", "main")
            commit(old)
            git("checkout", "-qb", "work")
            commit(old.replace("x = 1", "x = 2"))
            git("checkout", "-q", "main")
            commit(old.replace("    pass", "    raise"))
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(silent.main(["--repo", folder, "--base-ref", "main", "--head-ref", "work"]), 0)

    def test_annotation_text_cannot_start_another_command(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            report("T", [("a,b:c.py", 1, "x\n::error::y")], report_only=True)
        self.assertIn("file=a%2Cb%3Ac.py,line=1,title=T::x%0A::error::y\n", out.getvalue())

    def test_test_paths(self):
        for path in ("tests/a.py", "src/test/java/A.java", "a.spec.ts", "test_a.py", "AppTests/A.swift", "mock/a.js"):
            self.assertTrue(is_test_path(path), path)
        for path in ("src/contest.py", "app/latest.ts", "src/testimony.py"):
            self.assertFalse(is_test_path(path), path)


if __name__ == "__main__":
    unittest.main()
