from pathlib import Path
import subprocess

import pytest

from tools.swing_services.units import render


def test_independent_titles_timer_and_late_monitor(tmp_path):
    render(tmp_path, 'c'*40)
    assert '08..23:*' in (tmp_path/'prism-oci-monitor.timer').read_text()
    timer = (tmp_path/'prism-kis-titles.timer').read_text()
    assert 'OnCalendar=Mon..Fri *-*-* 08:33:00 Asia/Seoul' in timer and 'Persistent=false' in timer
    unit = (tmp_path/'prism-kis-titles.service').read_text()
    assert 'Restart=no' in unit and 'RuntimeMaxSec=115' in unit and 'live' not in unit
    timer = (tmp_path/'prism-kis-research.timer').read_text()
    assert 'OnCalendar=Mon..Fri *-*-* 17:35:00 Asia/Seoul' in timer and 'Persistent=false' in timer
    unit = (tmp_path/'prism-kis-research.service').read_text()
    assert 'Restart=no' in unit and 'RuntimeMaxSec=25min' in unit and unit.count('kis-research') == 2
    assert 'WorkingDirectory=%h/prism-mi/release-cccccccc' in unit.splitlines()
    assert f'ExecStart=/bin/bash tools/swing_services/launch.sh {"c"*40} kis-research' in unit.splitlines()
    # Only the service is version-pinned. Updating it must not require a timer rewrite.
    render(tmp_path, 'd'*40)
    assert (tmp_path/'prism-kis-research.timer').read_text() == timer
    assert 'd'*40 in (tmp_path/'prism-kis-research.service').read_text()
    assert all('kis-titles' not in path.read_text() for path in tmp_path.glob('prism-oci-*'))


@pytest.mark.parametrize('blocked', ['mod.py', 'mod.pyc', '.env', 'package.json', 'node_modules/foo/readme.txt',
                                     'settings.yaml', 'run.log', 'alias.txt', 'git-error'])
def test_launch_pinned_tree(tmp_path, monkeypatch, blocked):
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
    assert launch('kis-research').stdout.strip() == '-B -m tools.swing_research_bars 0'
    for name in ('note.txt', 'note"1.txt', 'line\nbreak.log', 'scratch.tmp', 'image.png', 'note'):
        (repo/name).write_text('extra')
    assert launch().stdout.strip() == '-B -m tools.swing_session monitor 1'
    (repo/'tracked.py').write_text('changed')
    assert launch().returncode == 6
    (repo/'tracked.py').write_text('pass')
    if blocked == 'git-error':
        shim = py.parent/'git'
        shim.write_text('#!/bin/bash\nif [[ $1 == ls-files ]]; then exit 128; fi\nexec /usr/bin/git "$@"')
        shim.chmod(0o700)
        monkeypatch.setenv('PATH', str(py.parent)+':'+os.environ['PATH'])
    else:
        path = repo/blocked
        path.parent.mkdir(parents=True, exist_ok=True)
        if blocked == 'alias.txt':
            path.symlink_to('note.txt')
        else:
            path.write_text('pass')
        if blocked == 'run.log':
            path.chmod(0o700)
    assert launch().returncode == 6
    git('add','note.txt')
    assert launch().returncode == 6
