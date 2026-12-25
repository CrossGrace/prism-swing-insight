"""Render user units in a review directory. No installation or service control."""
from pathlib import Path
import re
import sys

SLOTS = {'feed': '08:45', 'practice': '08:51', 'live': '08:51', 'r5': '08:20', 'preflight': '08:46',
         'monitor': '08..23:*', 'kis-titles': '08:33', 'kis-compare': '08:50', 'kis-research': '17:35',
         'report': '15:42', 'flows': '15:45'}
# Started once more, a minute after the PC or WSL is back. Persistent=true would not do that: it only makes up for a
# time that passed while the PC was off, not for a job that had started and was cut off. tools/swing_session.py ends
# at once outside the job's hours. The monitor comes back with its next minute.
WITH_PC = ('feed', 'practice', 'live', 'r5', 'preflight', 'report', 'flows')


def render(folder, sha):
    if not re.fullmatch('[0-9a-f]{40}', sha):
        raise ValueError('deployment SHA')
    for job, slot in SLOTS.items():
        name = 'prism-'+job if job.startswith('kis-') else 'prism-oci-'+job
        isolation = 'RestrictAddressFamilies=AF_UNIX' if job == 'practice' else ''
        recurring = job in ('feed','practice','live')
        watch = 'WatchdogSec=90' if recurring else 'RuntimeMaxSec=2h'
        if job == 'kis-titles':
            watch = 'RuntimeMaxSec=115'
        restart, pause, limit = 'no', 15, 600
        if recurring:
            # Held shares have no stop without these. They are tried all day: after 15 seconds, then once a minute,
            # because the broker issues a login only once a minute.
            restart, limit = 'on-abnormal', 0
        if job == 'r5':
            restart, pause = 'on-failure', 60
        more = 'RestartForceExitStatus=1\nRestartSteps=1\nRestartMaxDelaySec=60' if recurring else ''
        if job == 'kis-compare':
            watch = 'RuntimeMaxSec=535'
        if job == 'r5':
            watch = 'RuntimeMaxSec=28min'
        if job == 'kis-research':
            watch = 'RuntimeMaxSec=25min'
        service = f"""[Unit]
Description=OCI {job} {sha[:8]}
StartLimitIntervalSec={limit}
StartLimitBurst=20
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
{more}
RestartPreventExitStatus=2 3 4 5 6
RestartSec={pause}
"""
        (folder/(name+'.service')).write_text(service)
        back = '\nOnStartupSec=60' if job in WITH_PC else ''
        (folder/(name+'.timer')).write_text(f"""[Unit]
Description=OCI {job} trading day
[Timer]
OnCalendar=Mon..Fri *-*-* {slot}:00 Asia/Seoul{back}
AccuracySec=1s
Persistent=false
[Install]
WantedBy=timers.target
""")


if __name__ == '__main__':
    render(Path(sys.argv[1]), sys.argv[2])
