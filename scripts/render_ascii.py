#!/usr/bin/env python3
"""Convert an image file to HTML ASCII art with ascii-magic.

Usage: render_ascii.py <image> <output.html> [--columns N] [--width-ratio N]

This script is invoked with the interpreter from OpenLauncher's self-contained
virtual environment, so it never relies on packages installed in system Python.
"""

import argparse
import sys


def main() -> int:
    parser = argparse.ArgumentParser(description="Render an image as HTML ASCII art.")
    parser.add_argument("image", help="Source image path")
    parser.add_argument("output", help="Destination HTML file path")
    parser.add_argument("--columns", type=int, default=200, help="Output character columns")
    parser.add_argument("--width-ratio", type=int, default=2, help="Character width ratio")
    args = parser.parse_args()

    try:
        from ascii_magic import AsciiArt
    except Exception as exc:  # pragma: no cover - exercised through the CLI wrapper
        print(f"ascii-magic is not available: {exc}", file=sys.stderr)
        return 2

    try:
        art = AsciiArt.from_image(args.image)
        art.to_html_file(args.output, columns=args.columns, width_ratio=args.width_ratio)
    except Exception as exc:
        print(f"Could not convert image to ASCII art: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
