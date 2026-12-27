from pricing import Line, line_price


def test_line():
    assert line_price(Line(200, 5)) == 1000
