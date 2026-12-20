from src.query import coverage_decider as cd


def _patch(monkeypatch, mileage, time):
    monkeypatch.setattr(cd, "_mileage_overage_state", lambda e: mileage)
    monkeypatch.setattr(cd, "_time_overage_state", lambda e: time)


def test_weak_match_within_limits_needs_review(monkeypatch):
    _patch(monkeypatch, "ok", "ok")
    assert cd.decide_one_clause({}, 0.3, False) == "POSSIBLY_COVERED"


def test_strong_match_within_limits_is_covered(monkeypatch):
    _patch(monkeypatch, "ok", "ok")
    assert cd.decide_one_clause({}, 0.9, False) == "COVERED"


def test_weak_match_far_over_limit_stays_not_covered(monkeypatch):
    _patch(monkeypatch, "far", "ok")
    assert cd.decide_one_clause({}, 0.3, False) == "NOT_COVERED"


def test_exclusion_still_wins(monkeypatch):
    _patch(monkeypatch, "ok", "ok")
    assert cd.decide_one_clause({}, 0.3, True) == "NOT_COVERED"
