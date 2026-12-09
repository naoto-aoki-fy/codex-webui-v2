"""Discover unittest cases and run an exact subset with ordinary unittest fixtures."""

import json
import sys
import unittest
from pathlib import Path


def cases(suite):
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from cases(test)
        else:
            yield test


class Result(unittest.TextTestResult):
    def __init__(self, *args):
        super().__init__(*args)
        self.outcomes = {}
        self.current = None

    def startTest(self, test):
        super().startTest(test)
        self.current = test.id()
        self.outcomes[self.current] = "passed"

    def stopTest(self, test):
        self.current = None
        super().stopTest(test)

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        key = self.current or test.id()
        if self.outcomes.get(key) != "failed":
            self.outcomes[key] = "skipped"

    def addError(self, test, err):
        super().addError(test, err)
        self.outcomes[test.id()] = "failed"

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.outcomes[test.id()] = "failed"

    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test)
        self.outcomes[test.id()] = "failed"

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is not None:
            self.outcomes[test.id()] = "failed"

    def outcome(self, test):
        test_type = type(test)
        for key in (test.id(), f"setUpClass ({test_type.__module__}.{test_type.__qualname__})",
                    f"setUpModule ({test_type.__module__})"):
            if key in self.outcomes:
                return self.outcomes[key]
        return "not run"


def main(command, output, selection=None):
    loader = unittest.TestLoader()
    inventory = list(cases(loader.discover("tests/python")))
    if loader.errors:
        raise ValueError("\n".join(loader.errors))
    if len({test.id() for test in inventory}) != len(inventory):
        raise ValueError("Duplicate unittest case IDs.")
    if command == "list":
        output.write_text(json.dumps([test.id() for test in inventory]), encoding="utf-8")
        return 0

    requested = set(json.loads(Path(selection).read_text(encoding="utf-8")))
    selected = [test for test in inventory if test.id() in requested]
    if not requested or len(selected) != len(requested):
        raise ValueError("Some selected unittest cases are no longer available.")
    result = unittest.TextTestRunner(verbosity=2, resultclass=Result).run(unittest.TestSuite(selected))
    output.write_text(json.dumps({test.id(): result.outcome(test) for test in selected}), encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1], Path(sys.argv[2]), *sys.argv[3:]))
    except ValueError as error:
        sys.exit(str(error))
