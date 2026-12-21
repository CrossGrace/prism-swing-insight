"""Fail-closed release readiness check; explicit --promote fast-forwards release."""
import argparse
import json
import re
import subprocess

REPO = "CrossGrace/prism-swing-insight"
REQUIRED = ("CI", "Report data safety", "Swing predeploy")


def api(path, *args):
    result = subprocess.run(["gh", "api", path, *args], check=True,
                            capture_output=True, text=True)
    return json.loads(result.stdout)


def get_sha(branch):
    return api(f"repos/{REPO}/git/ref/heads/{branch}")["object"]["sha"]


def verify(sha):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise SystemExit("Provide a full 40-character main commit SHA.")
    if get_sha("main") != sha:
        raise SystemExit("Requested SHA is no longer main HEAD; verify latest main again.")
    release = get_sha("release")
    comparison = api(f"repos/{REPO}/compare/{release}...{sha}")
    if comparison["status"] not in ("ahead", "identical") or comparison["behind_by"]:
        raise SystemExit("Release cannot be fast-forwarded to the verified main SHA.")
    query = f"repos/{REPO}/actions/runs?head_sha={sha}&branch=main&event=push&per_page=100"
    response = api(query)
    if response["total_count"] > len(response["workflow_runs"]):
        raise SystemExit("Too many workflow runs; refusing ambiguous release status.")
    verified = {}
    for name in REQUIRED:
        candidates = [run for run in response["workflow_runs"]
                      if run["name"] == name and run["head_sha"] == sha]
        if not candidates:
            raise SystemExit(f"Missing main push workflow: {name}")
        run = max(candidates, key=lambda item: item["id"])
        if run["status"] != "completed" or run["conclusion"] != "success":
            raise SystemExit(f"Required workflow not successful: {name} ({run['status']}/{run['conclusion']})")
        verified[name] = run
        print(f"PASS {name}: {run['html_url']}")
    run = verified["Swing predeploy"]
    artifacts = api(f"repos/{REPO}/actions/runs/{run['id']}/artifacts?per_page=100")["artifacts"]
    if not any(item["name"] == f"swing-dashboard-{sha}" and not item["expired"]
               and item["size_in_bytes"] > 0 for item in artifacts):
        raise SystemExit("Missing or expired exact-SHA Swing artifact.")
    print(f"PASS release {release[:12]} -> {sha[:12]}; artifact available")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sha", help="Exact main SHA approved for release")
    parser.add_argument("--promote", action="store_true",
                        help="Fast-forward the release ref only after local Stage verification")
    args = parser.parse_args()
    verify(args.sha)
    if not args.promote:
        print("Read-only: release unchanged. After explicit approval, rerun with --promote.")
        return
    if get_sha("main") != args.sha:
        raise SystemExit("Main advanced during verification; no promotion.")
    updated = api(f"repos/{REPO}/git/refs/heads/release", "--method", "PATCH",
                  "-f", f"sha={args.sha}", "-F", "force=false")
    if updated["object"]["sha"] != args.sha:
        raise SystemExit("Release update response mismatch; check remote state.")
    print("Release ref updated only. Verify the WSL production process and authenticated Quick Tunnel separately.")


if __name__ == "__main__":
    main()
