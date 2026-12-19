"""Optional external statistics, outside the DB cycle."""

def test_model_grading():
    from tools.dbv1_quality import grade
    full = dict(sessions=10,required=50,recalled=48,claims=100,accurate=99,duplicates=5,
                numbers=30,matched=30,missing_numbers=0,unsupported=0,future=0,other_symbol=0,
                schema_published=0)
    assert grade(full)=='PASS'
    assert grade(full | dict(sessions=9))=='BLOCKED'
    assert grade(full | dict(future=1))=='FAIL'
    assert grade(full | dict(sessions=1,future=1))=='FAIL'
    assert grade(full | dict(sessions=1,matched=29))=='FAIL'
