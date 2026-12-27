"""OpenBench adapter for `pi_stock` (see pi_eval_common.py)."""
import importlib.util
import os

_spec = importlib.util.spec_from_file_location(
    "_pi_eval_common_pi_stock", os.path.join(os.path.dirname(os.path.abspath(__file__)), "pi_eval_common.py"))
_common = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_common)

NAME = "pi_stock"
PROFILE = "pi_stock"
ADAPTER_API_VERSION = 2
MODELS = _common.MODELS
DOCTOR = {"cli": _common.PROFILES[PROFILE]["exe"], "auth": _common.doctor_auth(PROFILE)}


def version():
    return _common.version(PROFILE)


def run(instruction, workdir, model, timeout_s):
    return _common.run(PROFILE, instruction, workdir, model, timeout_s)
