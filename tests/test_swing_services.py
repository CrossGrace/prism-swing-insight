from pathlib import Path
import subprocess

from tools.swing_services.units import render


def test_independent_titles_timer_and_late_monitor(tmp_path):
    render(tmp_path, 'c'*40)
    assert '08..23:*' in (tmp_path/'prism-oci-monitor.timer').read_text()
    timer = (tmp_path/'prism-kis-titles.timer').read_text()
    assert '08:33:00 Asia/Seoul' in timer and 'Persistent=false' in timer
    unit = (tmp_path/'prism-kis-titles.service').read_text()
    assert 'Restart=no' in unit and 'RuntimeMaxSec=115' in unit and 'live' not in unit


def test_launch_pinned_tree(tmp_path):
    import os
    def git(*args):
        return subprocess.check_output(['git',*args],cwd=repo,text=True).strip()
    repo = tmp_path/'fixture'
    repo.mkdir()
    git('init','-q')
    (repo/'tracked.py').write_text('pass')
    git('add','tracked.py')
    git('-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','base')
    sha = git('rev-parse','HEAD')
    folder = tmp_path/'prism-mi'/('release-'+sha[:8])
    folder.parent.mkdir()
    folder.symlink_to(repo, target_is_directory=True)
    py = tmp_path/'.local/share/prism-swing/venv/bin/python'
    py.parent.mkdir(parents=True)
    py.write_text('#!/bin/bash\necho "$* ${PRISM_SWING_UNTRACKED:-0}"')
    py.chmod(0o700)
    def launch(job='monitor'):
        return subprocess.run(['bash',Path('tools/swing_services/launch.sh').resolve(),sha,job],
                              cwd=folder,env=dict(os.environ,HOME=str(tmp_path),PWD=str(folder)),
                              capture_output=True,text=True)
    assert launch('kis-titles').stdout.strip() == '-B -m tools.kis_titles daily 0'
    (repo/'note.txt').write_text('extra')
    assert launch().stdout.strip() == '-B -m tools.swing_session monitor 1'
    (repo/'tracked.py').write_text('changed')
    assert launch().returncode == 6
    (repo/'tracked.py').write_text('pass')
    (repo/'mod.py').write_text('pass')
    assert launch().returncode == 6
    git('add','mod.py')
    assert launch().returncode == 6
