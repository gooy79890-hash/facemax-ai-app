#!/usr/bin/env python3
"""
restore_plugins_pbxproj.py

`npx cap sync ios` rewrites App.xcodeproj/project.pbxproj and removes any
source files that are not registered as npm Capacitor plugins — including our
hand-rolled CameraOvalPlugin and ScreenshotPlugin.

This script re-injects exactly the four sections that Xcode needs so both
plugins are compiled into every build.  Run it right after `cap sync`.
"""

import sys
import os

PBXPROJ = os.path.join(
    os.path.dirname(__file__),
    "..", "App.xcodeproj", "project.pbxproj"
)

# Each entry is (anchor_substring, line_to_inject).
# The line is inserted right after the first line that contains the anchor,
# but only when the line_to_inject is not already present in the file.

BUILD_FILE_ENTRIES = [
    # ScreenshotPlugin
    (
        "AA0000000000000000000001 /* ScreenshotPlugin.swift */",
        "\t\tAA0000000000000000000002 /* ScreenshotPlugin.swift in Sources */ = {isa = PBXBuildFile; fileRef = AA0000000000000000000001 /* ScreenshotPlugin.swift */; };",
    ),
    (
        "AA0000000000000000000003 /* ScreenshotPlugin.m */",
        "\t\tAA0000000000000000000004 /* ScreenshotPlugin.m in Sources */ = {isa = PBXBuildFile; fileRef = AA0000000000000000000003 /* ScreenshotPlugin.m */; };",
    ),
    # CameraOvalPlugin
    (
        "BB0000000000000000000001 /* CameraOvalPlugin.swift */",
        "\t\tBB0000000000000000000002 /* CameraOvalPlugin.swift in Sources */ = {isa = PBXBuildFile; fileRef = BB0000000000000000000001 /* CameraOvalPlugin.swift */; };",
    ),
    (
        "BB0000000000000000000003 /* CameraOvalPlugin.m */",
        "\t\tBB0000000000000000000004 /* CameraOvalPlugin.m in Sources */ = {isa = PBXBuildFile; fileRef = BB0000000000000000000003 /* CameraOvalPlugin.m */; };",
    ),
]

FILE_REF_ENTRIES = [
    (
        "504EC30E1FED79650016851F /* Assets.xcassets */",
        "\t\tAA0000000000000000000001 /* ScreenshotPlugin.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = ScreenshotPlugin.swift; sourceTree = \"<group>\"; };",
    ),
    (
        "AA0000000000000000000001 /* ScreenshotPlugin.swift */",
        "\t\tAA0000000000000000000003 /* ScreenshotPlugin.m */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.objc; path = ScreenshotPlugin.m; sourceTree = \"<group>\"; };",
    ),
    (
        "AA0000000000000000000003 /* ScreenshotPlugin.m */",
        "\t\tBB0000000000000000000001 /* CameraOvalPlugin.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = CameraOvalPlugin.swift; sourceTree = \"<group>\"; };",
    ),
    (
        "BB0000000000000000000001 /* CameraOvalPlugin.swift */",
        "\t\tBB0000000000000000000003 /* CameraOvalPlugin.m */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.objc; path = CameraOvalPlugin.m; sourceTree = \"<group>\"; };",
    ),
]

# Entries that go inside the PBXGroup (file listing) and PBXSourcesBuildPhase
GROUP_ENTRIES = [
    (
        "504EC30E1FED79650016851F /* Assets.xcassets */,",
        "\t\t\t\tAA0000000000000000000001 /* ScreenshotPlugin.swift */,",
    ),
    (
        "AA0000000000000000000001 /* ScreenshotPlugin.swift */,",
        "\t\t\t\tAA0000000000000000000003 /* ScreenshotPlugin.m */,",
    ),
    (
        "AA0000000000000000000003 /* ScreenshotPlugin.m */,",
        "\t\t\t\tBB0000000000000000000001 /* CameraOvalPlugin.swift */,",
    ),
    (
        "BB0000000000000000000001 /* CameraOvalPlugin.swift */,",
        "\t\t\t\tBB0000000000000000000003 /* CameraOvalPlugin.m */,",
    ),
]

SOURCES_PHASE_ENTRIES = [
    (
        "/* Sources */",
        "\t\t\t\tAA0000000000000000000002 /* ScreenshotPlugin.swift in Sources */,",
    ),
    (
        "AA0000000000000000000002 /* ScreenshotPlugin.swift in Sources */,",
        "\t\t\t\tAA0000000000000000000004 /* ScreenshotPlugin.m in Sources */,",
    ),
    (
        "AA0000000000000000000004 /* ScreenshotPlugin.m in Sources */,",
        "\t\t\t\tBB0000000000000000000002 /* CameraOvalPlugin.swift in Sources */,",
    ),
    (
        "BB0000000000000000000002 /* CameraOvalPlugin.swift in Sources */,",
        "\t\t\t\tBB0000000000000000000004 /* CameraOvalPlugin.m in Sources */,",
    ),
]


def inject(lines: list[str], anchor: str, new_line: str) -> list[str]:
    """Insert new_line after the first line containing anchor, if not already present."""
    if any(new_line.strip() in l for l in lines):
        return lines  # already there

    result = []
    inserted = False
    for line in lines:
        result.append(line)
        if not inserted and anchor in line:
            result.append(new_line + "\n")
            inserted = True

    if not inserted:
        print(f"  WARNING: anchor not found — '{anchor[:60]}'")

    return result


def main():
    pbxproj = os.path.abspath(PBXPROJ)
    if not os.path.exists(pbxproj):
        print(f"ERROR: pbxproj not found at {pbxproj}")
        sys.exit(1)

    with open(pbxproj, "r", encoding="utf-8") as f:
        lines = f.readlines()

    original_count = len(lines)

    for anchor, entry in BUILD_FILE_ENTRIES:
        lines = inject(lines, anchor, entry)
    for anchor, entry in FILE_REF_ENTRIES:
        lines = inject(lines, anchor, entry)
    for anchor, entry in GROUP_ENTRIES:
        lines = inject(lines, anchor, entry)
    for anchor, entry in SOURCES_PHASE_ENTRIES:
        lines = inject(lines, anchor, entry)

    with open(pbxproj, "w", encoding="utf-8") as f:
        f.writelines(lines)

    added = len(lines) - original_count
    print(f"✅ pbxproj restored — {added} lines added")

    # Final check
    content = "".join(lines)
    for plugin in ("CameraOvalPlugin", "ScreenshotPlugin"):
        count = content.count(plugin)
        print(f"   {plugin}: {count} references")
        if count < 4:
            print(f"   WARNING: expected ≥4 references for {plugin}, got {count}")
            sys.exit(1)

    print("✅ All custom plugins verified in pbxproj")


if __name__ == "__main__":
    main()
