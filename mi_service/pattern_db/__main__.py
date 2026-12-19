import argparse
from pathlib import Path

from . import collect_registry, publish_wiki


def main():
    parser = argparse.ArgumentParser(description="Build a versioned TA-Lib Pattern Wiki")
    parser.add_argument("--expected-version", required=True)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    registry = collect_registry(expected_version=args.expected_version)
    path = publish_wiki(registry, args.output)
    print(f"{len(registry['functions'])} functions: {path}")


if __name__ == "__main__":
    main()
