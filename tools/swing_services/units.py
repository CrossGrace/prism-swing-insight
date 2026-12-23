"""Render user units in a review directory. No installation or service control."""
from pathlib import Path
import re
import sys


def render(folder, sha):
    if not re.fullmatch('[0-9a-f]{40}', sha):
        raise ValueError('deployment SHA')
    for job, slot in [('feed','08:45'), ('practice','08:51'), ('live','08:51'),
                      ('r5','08:20'), ('preflight','08:46'), ('monitor','08..23:*'), ('kis-titles','08:33'), ('kis-compare','08:50'),
                      ('kis-research','17:35'), ('report','15:42'), ('flows','15:45')]:
        name = 'prism-'+job if job.startswith('kis-') else 'prism-oci-'+job
        isolation = 'RestrictAddressFamilies=AF_UNIX' if job == 'practice' else ''
        recurring = job in ('feed','practice','live')
        watch = 'WatchdogSec=90' if recurring else 'RuntimeMaxSec=2h'
        if job == 'kis-titles':
            watch = 'RuntimeMaxSec=115'
        restart = 'on-abnormal' if recurring else 'no'
        force = 'RestartForceExitStatus=1' if recurring else ''
        burst = 3 if recurring else 20
        if job == 'kis-compare':
            watch = 'RuntimeMaxSec=535'
        if job == 'r5':
            watch = 'RuntimeMaxSec=28min'
        if job == 'kis-research':
            watch = 'RuntimeMaxSec=25min'
        service = f"""[Unit]
Description=OCI {job} {sha[:8]}
StartLimitIntervalSec=600
StartLimitBurst={burst}
[Service]
Type=exec
WorkingDirectory=%h/prism-mi/release-{sha[:8]}
Environment=PRISM_DISABLE_SIGNAL_PUBLISH=1 TZ=Asia/Seoul GIT_OPTIONAL_LOCKS=0
Environment=PATH=%h/.local/lib/node-v22.24.0/bin:/usr/local/bin:/usr/bin:/bin
UnsetEnvironment=PYTHONPATH PYTHONHOME
UMask=0077
LimitCORE=0
NoNewPrivileges=yes
{isolation}
ExecStart=/bin/bash tools/swing_services/launch.sh {sha} {job}
{watch}
TimeoutStopSec=20
Restart={restart}
{force}
RestartPreventExitStatus=2 3 4 5 6
RestartSec=15
"""
        (folder/(name+'.service')).write_text(service)
        (folder/(name+'.timer')).write_text(f"""[Unit]
Description=OCI {job} trading day
[Timer]
OnCalendar=Mon..Fri *-*-* {slot}:00 Asia/Seoul
AccuracySec=1s
Persistent=false
[Install]
WantedBy=timers.target
""")


if __name__ == '__main__':
    render(Path(sys.argv[1]), sys.argv[2])
