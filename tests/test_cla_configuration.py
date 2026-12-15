from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_cla_covers_dual_licensing_and_limited_successors() -> None:
    cla = (ROOT / "CLA.md").read_text(encoding="utf-8")

    required_terms = (
        "retain ownership",
        "commercial or proprietary",
        "sublicense and relicense",
        "previously submitted",
        "Project Successor",
        "substantially all of the Project",
    )
    for term in required_terms:
        assert term in cla

    assert "IP corporation" not in cla
    assert "patent license You granted under this Section" in cla
    assert "patent licenses granted to You under this Agreement" not in cla


def test_korean_cla_matches_the_authoritative_version() -> None:
    english = (ROOT / "CLA.md").read_text(encoding="utf-8")
    korean = (ROOT / "CLA_ko.md").read_text(encoding="utf-8")

    assert "[한국어 번역](CLA_ko.md)" in english
    assert "[영문 원본](CLA.md)" in korean
    assert "불일치하는 경우 영문 원본이 우선" in korean
    assert "버전 1.0" in korean

    required_korean_terms = (
        "저작권을 계속 보유",
        "상업 또는 독점 라이선스 조건",
        "재라이선스",
        "이전에 제출한 기여물",
        "프로젝트 승계인",
        "프로젝트의 전부 또는 실질적 전부",
        "해당 피소 당사자에게 부여한 특허 라이선스",
        "대한민국 법률",
        "서울중앙지방법원",
    )
    for term in required_korean_terms:
        assert term in korean


def test_fork_contribution_guides_do_not_gate_prs_on_cla() -> None:
    for filename in ("CONTRIBUTING.md", "CONTRIBUTING_ko.md"):
        guide = (ROOT / filename).read_text(encoding="utf-8")
        assert "CLA" not in guide
        assert "I have read the CLA Document and I hereby sign the CLA" not in guide

    assert not (ROOT / ".github" / "workflows" / "cla.yml").exists()
