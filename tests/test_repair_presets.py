import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from fastapi import HTTPException, Request
import main as app


class PresetTests(unittest.TestCase):
    def setUp(self):
        store = tempfile.TemporaryDirectory()
        self.addCleanup(store.cleanup)
        self.path = Path(store.name) / "presets.json"
        replacement = patch.object(app, "REPAIR_PRESETS_FILE", str(self.path))
        replacement.start()
        self.addCleanup(replacement.stop)
        self.admin = Request({"type": "http", "headers": []})
        self.admin.state.user = {"role": "admin"}
        self.user = Request({"type": "http", "headers": []})
        self.user.state.user = {"role": "user"}
        self.payload = app.RepairPresetInput(name=" Test ", prompt="repair the drawing")

    def test_access(self):
        with patch.object(app, "authenticated_user", return_value=None):
            with self.assertRaises(HTTPException) as err:
                app.list_repair_presets(Request({"type": "http", "headers": []}))
            self.assertEqual(err.exception.status_code, 401)
        for fn, args in [(app.create_repair_preset, (self.payload,)),
                         (app.update_repair_preset, ("id", "rev", self.payload)),
                         (app.delete_repair_preset, ("id", "rev"))]:
            with self.assertRaises(HTTPException) as err:
                fn(self.user, *args)
            self.assertEqual(err.exception.status_code, 403)
        self.assertFalse(self.path.exists())

    def test_shared_crud_and_stale_revision(self):
        created = app.create_repair_preset(self.admin, self.payload)
        self.assertTrue(created["can_manage"])
        row = created["items"][0]
        self.assertEqual((row["name"], row["scope"]), ("Test", "all"))
        self.assertEqual(app.list_repair_presets(self.user), {"items": [row], "can_manage": False})
        self.payload.scope = "local"
        edited = app.update_repair_preset(self.admin, row["id"], row["revision"], self.payload)["items"][0]
        self.assertEqual(edited["scope"], "local")
        with self.assertRaises(HTTPException) as err:
            app.delete_repair_preset(self.admin, row["id"], row["revision"])
        self.assertEqual(err.exception.status_code, 409)
        app.delete_repair_preset(self.admin, edited["id"], edited["revision"])
        self.assertEqual(app.list_repair_presets(self.user)["items"], [])

    def test_invalid_inputs_and_builtins(self):
        with self.assertRaises(ValueError):
            app.RepairPresetInput(name="test", prompt="hello", scope="other")
        self.payload.name = "  "
        with self.assertRaises(HTTPException):
            app.create_repair_preset(self.admin, self.payload)
        with self.assertRaises(HTTPException):
            app.delete_repair_preset(self.admin, "playrix", "none")
        self.assertFalse(self.path.exists())
