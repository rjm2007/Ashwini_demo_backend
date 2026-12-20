from src.services.source_pages import correct_source_pages


def test_moves_row_to_the_page_with_its_words():
    pages = [{"page": 1, "text": "Contents. Engine coverage see page 3"},
             {"page": 2, "text": "Coverage Details Engine (LOL: HD, $22,500; MD, $17,500)"},
             {"page": 3, "text": "Exclusions"}]
    rows = [{"source_reference": {"page": 3, "text_reference": "Engine (LOL: HD, $22,500; MD, $17,500)"}},
            {"source_reference": {"page": 1, "text_reference": "x", "bbox": {"l": 1, "t": 1, "r": 2, "b": 2}}}]
    assert correct_source_pages(rows, pages) == 1
    assert rows[0]["source_reference"]["page"] == 2
    assert rows[1]["source_reference"]["page"] == 1  # table rows with a box keep their page


def test_no_pages_no_change():
    assert correct_source_pages([{"source_reference": {"page": 2, "text_reference": "abc def ghi"}}], []) == 0
