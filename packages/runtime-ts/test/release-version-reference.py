"""Actual package-version comparison and interpreter-requirement semantics."""
import json
import sys

from packaging.specifiers import InvalidSpecifier, SpecifierSet
from packaging.version import Version

from nanobot.releases import release_version

args = json.load(sys.stdin)
comparisons = []
for left, right in args["comparisons"]:
    a, b = Version(left), Version(right)
    comparisons.append((a > b) - (a < b))
requirements = []
for version, requirement in args["requirements"]:
    try:
        requirements.append(SpecifierSet(requirement).contains(version, prereleases=True))
    except (InvalidSpecifier, ValueError):
        requirements.append(None)
canonical = []
for version in args["canonical"]:
    try:
        canonical.append(release_version(version))
    except ValueError:
        canonical.append(None)
print(json.dumps({"comparisons": comparisons, "requirements": requirements, "canonical": canonical}))
