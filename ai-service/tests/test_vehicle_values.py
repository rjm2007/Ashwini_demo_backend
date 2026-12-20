from src.services.vehicle_values import clean_vehicle_text, clean_vehicle_year


def test_form_labels_are_not_vehicle_values():
    for label in ("MAKE", "Model", "Engine", "YEAR", "VIN", "N/A", "unknown", " - ", "x", None):
        assert clean_vehicle_text(label) is None


def test_real_values_survive():
    assert clean_vehicle_text("Kenworth") == "Kenworth"
    assert clean_vehicle_text(" VNL64T N ") == "VNL64T N"
    assert clean_vehicle_text("Premium 2000+") == "Premium 2000+"


def test_year_guard():
    assert clean_vehicle_year("2019") == 2019
    assert clean_vehicle_year(2016) == 2016
    assert clean_vehicle_year("YEAR") is None
    assert clean_vehicle_year("3021") is None
