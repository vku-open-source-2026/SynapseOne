# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 VKU.VIC
# Copyright 2026 SynapseOne Contributors
# Licensed under the Apache License, Version 2.0 (the "License");
"""Offline SDK tests — stdlib echo server, no platform needed."""

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

from synapseone_sdk import (
    SynapseDXClient,
    SynapseDXError,
    SynapseOneClient,
    SynapseOneError,
    trigger_webhook,
    unwrap_executions,
)

_seen: dict = {}


class Echo(BaseHTTPRequestHandler):
    def _send(self):
        _seen["auth"] = self.headers.get("Authorization")
        _seen["key"] = self.headers.get("X-API-Key")
        _seen["headers"] = {k: v for k, v in self.headers.items()}
        _seen["path"] = self.path
        _seen["method"] = self.command
        length = int(self.headers.get("Content-Length") or 0)
        _seen["body"] = self.rfile.read(length).decode() if length else ""
        # List endpoints return arrays like the real API.
        is_list = self.command == "GET" and (
            self.path == "/v1/orgs"
            or self.path.startswith("/v1/executions")
            or self.path in ("/v1/templates", "/v1/workflows", "/v1/audit")
            or self.path in ("/v1/lds/licenses", "/v1/lds/datasources")
            or self.path.startswith("/v1/lds/datasources?")
            or self.path.split("?")[0].endswith("/entities")
            or self.path.endswith(
                (
                    "/accounts",
                    "/users",
                    "/roles",
                    "/policies",
                    "/credentials",
                    "/service-accounts",
                    "/attributes",
                )
            )
        )
        payload = b"[]" if is_list else json.dumps({"ok": True}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = _send
    do_POST = _send
    do_PUT = _send
    do_PATCH = _send
    do_DELETE = _send

    def log_message(self, *a):  # silent
        pass


class Failing(BaseHTTPRequestHandler):
    """Always answers 500 with a JSON error body (HTTP error-mapping tests)."""

    def _send(self):
        payload = b'{"error":"boom"}'
        self.send_response(500)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = _send
    do_POST = _send
    do_PUT = _send
    do_PATCH = _send
    do_DELETE = _send

    def log_message(self, *a):  # silent
        pass


def _server():
    srv = HTTPServer(("127.0.0.1", 0), Echo)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def _failing_server():
    srv = HTTPServer(("127.0.0.1", 0), Failing)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def test_trim_and_headers():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base + "/")
        assert c.base_url == base
        c.token = "t1"
        c.list_orgs()
        assert _seen["auth"] == "Bearer t1", _seen
        assert _seen["path"] == "/v1/orgs"
        c2 = SynapseOneClient(base, api_key="k1")
        c2.list_templates()
        assert _seen["key"] == "k1", _seen
    finally:
        srv.shutdown()


def test_network_error_wrapped():
    c = SynapseOneClient("http://127.0.0.1:1", timeout=2)
    try:
        c.list_orgs()
    except SynapseOneError as e:
        assert "synapseone" in str(e)
        return
    raise AssertionError("expected SynapseOneError")


def test_import():
    from synapseone_sdk import SynapseOneClient

    c = SynapseOneClient("http://localhost:8080")
    assert c.base_url == "http://localhost:8080"

    import os

    orig = os.environ.pop("SYNAPSEONE_BASE_URL", None)
    orig_legacy = os.environ.pop("SYNAPSEDX_BASE_URL", None)
    try:
        c_def = SynapseOneClient()
        # The console host is NOT the API: the default must be the gateway.
        assert c_def.base_url == "https://api.synapseone.space"
    finally:
        if orig is not None:
            os.environ["SYNAPSEONE_BASE_URL"] = orig
        if orig_legacy is not None:
            os.environ["SYNAPSEDX_BASE_URL"] = orig_legacy


def test_synapsedx_aliases():
    # Rebrand window: old class names and old import path keep working.
    assert SynapseDXClient is SynapseOneClient
    assert SynapseDXError is SynapseOneError
    from synapsedx_sdk import SynapseDXClient as ShimClient

    assert ShimClient is SynapseOneClient


def test_full_coverage_paths():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        c.login("a@b.c")
        assert _seen["path"] == "/v1/auth/login"
        c.refresh("rt")
        assert _seen["path"] == "/v1/auth/refresh"
        c.list_accounts("org1")
        assert _seen["path"] == "/v1/orgs/org1/accounts"
        c.user_policies("u1")
        assert _seen["path"] == "/v1/users/u1/policies"
        c.attach_policy("r1", "p1")
        assert _seen["path"] == "/v1/roles/r1/attach"
        c.detach_policy("r1", "p1")
        assert _seen["path"] == "/v1/roles/r1/policies/p1"
        assert _seen["method"] == "DELETE"
        c.role_policies("r1")
        assert _seen["path"] == "/v1/roles/r1/policies"
        c.assign_role("u1", "r1")
        assert _seen["path"] == "/v1/users/u1/assign"
        c.unassign_role("u1", "r1")
        assert _seen["path"] == "/v1/users/u1/roles/r1"
        c.user_roles("u1")
        assert _seen["path"] == "/v1/users/u1/roles"
        c.get_template("webhook-to-log")
        assert _seen["path"] == "/v1/templates/webhook-to-log"
        c.get_workflow("a/b")
        assert _seen["path"] == "/v1/workflows/a%2Fb"
        c.deactivate_workflow("w1")
        assert _seen["path"] == "/v1/workflows/w1/deactivate"
        c.execute_workflow("w1", {})
        assert _seen["path"] == "/v1/workflows/w1/execute"
        c.list_executions("limit=5")
        assert _seen["path"] == "/v1/executions?limit=5"
        c.get_execution("e1")
        assert _seen["path"] == "/v1/executions/e1"
        c.verify_api_key("k")
        assert _seen["path"] == "/v1/keys/verify"
        c.list_audit(actor="u@x")
        assert "actor=u%40x" in _seen["path"], _seen
        c.set_token("t")
        c.set_api_key("k")
        assert c.token == "t" and c.api_key == "k"
        doc = {"Statement": [{"Effect": "Allow", "Action": "*", "Resource": "*"}]}
        c.create_workflow("n", doc)
        assert _seen["path"] == "/v1/workflows"
        c.update_workflow("w1", name="renamed")
        assert _seen["path"] == "/v1/workflows/w1"
        c.delete_workflow("w1")
        assert _seen["path"] == "/v1/workflows/w1"
        assert _seen["method"] == "DELETE"
        c.list_api_keys("a1")
        assert _seen["path"] == "/v1/accounts/a1/keys"
    finally:
        srv.shutdown()


def test_service_account_token_omits_scopes_unless_given():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        c.service_account_token("sa1")
        assert _seen["path"] == "/v1/service-accounts/sa1/token"
        assert json.loads(_seen["body"]) == {}
        c.service_account_token("sa1", ["workflow:Execute"])
        assert json.loads(_seen["body"]) == {"scopes": ["workflow:Execute"]}
        c.service_account_token("sa1", [])
        assert json.loads(_seen["body"]) == {"scopes": []}
    finally:
        srv.shutdown()


def test_test_run_posts_definition_and_input():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        definition = {"nodes": [], "connections": {}}
        c.test_run(definition, {"value": 21})
        assert _seen["path"] == "/v1/workflows/test-run"
        assert _seen["method"] == "POST"
        assert json.loads(_seen["body"]) == {
            "definition": definition,
            "input": {"value": 21},
        }
    finally:
        srv.shutdown()


def test_list_executions_dict_and_envelope():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        c.list_executions(
            {"workflowId": "w1", "status": "error", "limit": 20, "includeData": True}
        )
        assert _seen["path"].startswith("/v1/executions?"), _seen
        assert "workflowId=w1" in _seen["path"], _seen
        assert "status=error" in _seen["path"], _seen
        assert "limit=20" in _seen["path"], _seen
        # get_execution includeData flag
        c.get_execution("e1", include_data=True)
        assert _seen["path"] == "/v1/executions/e1?includeData=true", _seen
    finally:
        srv.shutdown()


def test_unwrap_executions_accepts_envelope_and_array():
    assert unwrap_executions({"data": [{"id": "e1"}]}) == [{"id": "e1"}]
    assert unwrap_executions([{"id": "e2"}]) == [{"id": "e2"}]
    assert unwrap_executions(None) == []


def test_trigger_webhook_posts_to_path_without_auth():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        out = trigger_webhook(base, "transform", {"value": 21})
        assert _seen["path"] == "/webhook/transform", _seen
        assert _seen["method"] == "POST", _seen
        assert json.loads(_seen["body"]) == {"value": 21}, _seen
        assert out == {"ok": True}, out
        assert _seen["auth"] is None, _seen
    finally:
        srv.shutdown()


def test_call_passes_any_method_path_body_through():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        c.call("POST", "/v1/accounts/a1/credentials", {"name": "x"})
        assert _seen["path"] == "/v1/accounts/a1/credentials", _seen
        assert _seen["method"] == "POST", _seen
        assert json.loads(_seen["body"]) == {"name": "x"}, _seen
        c.call("get", "v1/workflows")
        assert _seen["path"] == "/v1/workflows", _seen
        assert _seen["method"] == "GET", _seen
    finally:
        srv.shutdown()


def test_credentials_crud_contract():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        c.workflow.create_credential(
            "a1",
            "stripe-live",
            "bearer",
            "s3cr3t",
            expires_at="2027-01-01T00:00:00Z",
        )
        assert _seen["path"] == "/v1/credentials", _seen
        assert _seen["method"] == "POST", _seen
        assert json.loads(_seen["body"]) == {
            "accountId": "a1",
            "name": "stripe-live",
            "kind": "bearer",
            "secret": "s3cr3t",
        }, _seen
        c.list_credentials("a1")
        assert _seen["path"] == "/v1/credentials?accountId=a1", _seen
        assert _seen["method"] == "GET", _seen
        c.get_credential("c1")
        assert _seen["path"] == "/v1/credentials/c1", _seen
        c.rotate_credential("c1", "n3w")
        assert _seen["path"] == "/v1/credentials/c1/rotate", _seen
        assert _seen["method"] == "POST", _seen
        assert json.loads(_seen["body"]) == {"secret": "n3w"}, _seen
        c.delete_credential("c1")
        assert _seen["path"] == "/v1/credentials/c1", _seen
        assert _seen["method"] == "DELETE", _seen
    finally:
        srv.shutdown()


def test_ai_agent_post_question_and_history():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        c.ai.agent(
            "how to create a workflow",
            [{"role": "user", "text": "hello"}],
        )
        assert _seen["path"] == "/v1/ai/agent", _seen
        assert _seen["method"] == "POST", _seen
        assert json.loads(_seen["body"]) == {
            "question": "how to create a workflow",
            "history": [{"role": "user", "text": "hello"}],
        }, _seen
    finally:
        srv.shutdown()


def test_lds_list_licenses_returns_array():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        assert c.list_lds_licenses() == [], _seen
        assert _seen["path"] == "/v1/lds/licenses", _seen
        assert _seen["method"] == "GET", _seen
    finally:
        srv.shutdown()


def test_lds_create_datasource_body():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        c.create_lds_datasource("parks", "Park", "CC-BY-4.0")
        assert _seen["path"] == "/v1/lds/datasources", _seen
        assert _seen["method"] == "POST", _seen
        assert json.loads(_seen["body"]) == {
            "name": "parks",
            "entityType": "Park",
            "license": "CC-BY-4.0",
        }, _seen
        # Optional fields are only sent when passed.
        c.create_lds_datasource(
            "parks",
            "Park",
            "CC-BY-4.0",
            slug="parks",
            license_url="https://example.com/license",
            contexts=["https://uri.etsi.org/ngsi-ld/v1/ngsi-ld-core-context.jsonld"],
            default_visibility="public",
            description="city parks",
            org_id="org1",
            account_id="acct1",
        )
        assert json.loads(_seen["body"]) == {
            "name": "parks",
            "entityType": "Park",
            "license": "CC-BY-4.0",
            "slug": "parks",
            "licenseUrl": "https://example.com/license",
            "contexts": ["https://uri.etsi.org/ngsi-ld/v1/ngsi-ld-core-context.jsonld"],
            "defaultVisibility": "public",
            "description": "city parks",
            "orgId": "org1",
            "accountId": "acct1",
        }, _seen
    finally:
        srv.shutdown()


def test_lds_datasource_crud_paths():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        assert c.list_lds_datasources() == [], _seen
        assert _seen["path"] == "/v1/lds/datasources", _seen
        c.list_lds_datasources(org_id="o1", account_id="a1")
        assert _seen["path"] == "/v1/lds/datasources?orgId=o1&accountId=a1", _seen
        c.get_lds_datasource("d1")
        assert _seen["path"] == "/v1/lds/datasources/d1", _seen
        c.update_lds_datasource(
            "d1", description="updated", default_visibility="restricted"
        )
        assert _seen["path"] == "/v1/lds/datasources/d1", _seen
        assert _seen["method"] == "PATCH", _seen
        assert json.loads(_seen["body"]) == {
            "description": "updated",
            "defaultVisibility": "restricted",
        }, _seen
        assert c.get_lds_datasource_stats("d1") == {"ok": True}, _seen
        assert _seen["path"] == "/v1/lds/datasources/d1/stats", _seen
        c.delete_lds_datasource("d1")
        assert _seen["path"] == "/v1/lds/datasources/d1", _seen
        assert _seen["method"] == "DELETE", _seen
    finally:
        srv.shutdown()


def test_lds_set_attributes_puts_attribute_list():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        assert c.get_lds_datasource_attributes("d1") == [], _seen
        assert _seen["path"] == "/v1/lds/datasources/d1/attributes", _seen
        assert _seen["method"] == "GET", _seen
        attrs = [
            {"name": "name", "ngsiLdType": "Property", "visibility": "public"},
            {"name": "capacity", "sourceField": "capacity_total"},
        ]
        c.set_lds_datasource_attributes("d1", attrs)
        assert _seen["path"] == "/v1/lds/datasources/d1/attributes", _seen
        assert _seen["method"] == "PUT", _seen
        assert json.loads(_seen["body"]) == {"attributes": attrs}, _seen
    finally:
        srv.shutdown()


def test_lds_ingest_records_single_list_and_envelope():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        c.ingest_lds_records("d1", {"id": "Park:1", "name": "Central"})
        assert _seen["path"] == "/v1/lds/datasources/d1/records", _seen
        assert _seen["method"] == "POST", _seen
        assert json.loads(_seen["body"]) == {"id": "Park:1", "name": "Central"}, _seen
        c.ingest_lds_records("d1", [{"id": "Park:1"}, {"id": "Park:2"}])
        assert json.loads(_seen["body"]) == {
            "records": [{"id": "Park:1"}, {"id": "Park:2"}]
        }, _seen
        c.ingest_lds_records("d1", {"records": [{"id": "Park:3"}]})
        assert json.loads(_seen["body"]) == {"records": [{"id": "Park:3"}]}, _seen
    finally:
        srv.shutdown()


def test_lds_entities_with_query_params():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        out = c.list_lds_entities("d1", limit=5, offset=10, visibility="public")
        assert isinstance(out, list), out
        assert (
            _seen["path"]
            == "/v1/lds/datasources/d1/entities?limit=5&offset=10&visibility=public"
        ), _seen
        c.list_lds_entities("d1")
        assert _seen["path"] == "/v1/lds/datasources/d1/entities", _seen
        c.list_lds_entities("d1", visibility="restricted")
        assert _seen["path"] == (
            "/v1/lds/datasources/d1/entities?visibility=restricted"
        ), _seen
        c.get_lds_entity("d1", "urn:ngsi-ld:Park:1")
        assert _seen["path"] == (
            "/v1/lds/datasources/d1/entities/urn%3Angsi-ld%3APark%3A1"
        ), _seen
    finally:
        srv.shutdown()


def test_lds_http_error_mapping():
    srv = _failing_server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        try:
            c.list_lds_licenses()
        except SynapseOneError as e:
            assert "500" in str(e) and "boom" in str(e), e
            return
        raise AssertionError("expected SynapseOneError")
    finally:
        srv.shutdown()


def test_credential_lifecycle_and_delegated_exchange_paths():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        c.iam.register("new@example.com", "correct horse battery", "acme", "New User")
        assert _seen["path"] == "/v1/auth/register"
        assert json.loads(_seen["body"])["password"] == "correct horse battery"
        c.iam.login_with_password("new@example.com", "correct horse battery", "acme")
        assert _seen["path"] == "/v1/auth/login"
        c.iam.change_password("old password", "new password 123")
        assert _seen["path"] == "/v1/auth/password/change"
        c.iam.request_password_reset("new@example.com", "acme")
        assert _seen["path"] == "/v1/auth/password/forgot"
        c.iam.reset_password("tok", "new password 123")
        assert _seen["path"] == "/v1/auth/password/reset"
        c.iam.verify_email("tok")
        assert _seen["path"] == "/v1/auth/email/verify"
        c.iam.request_email_verification()
        assert _seen["path"] == "/v1/auth/email/verify/request"
        c.iam.list_sessions()
        assert _seen["path"] == "/v1/auth/sessions"
        c.iam.revoke_session("s1")
        assert _seen["path"] == "/v1/auth/sessions/s1"
        c.iam.exchange_token(
            "u1",
            account_id="a1",
            scopes=["faststore:get"],
            audience="dx",
            ttl_seconds=300,
        )
        assert _seen["path"] == "/v1/auth/exchange"
        body = json.loads(_seen["body"])
        assert body["userId"] == "u1"
        assert body["scopes"] == ["faststore:get"]
        assert body["ttlSeconds"] == 300
        c.iam.create_api_key("a1")
        assert json.loads(_seen["body"])["scopes"] == ["*:read"]
    finally:
        srv.shutdown()


def test_lakehouse_namespace_table_and_snapshot_routes():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        assert c.lakehouse.create_namespace("analytics") == {"ok": True}
        assert _seen["method"] == "POST"
        assert _seen["path"] == "/v1/lakehouse/namespaces"
        assert json.loads(_seen["body"]) == {"name": "analytics"}

        c.lakehouse.append(
            "analytics", "events", [{"id": "a"}], idempotency_key="batch-1"
        )
        assert _seen["path"] == "/v1/lakehouse/namespaces/analytics/tables/events/rows"
        assert json.loads(_seen["body"]) == {
            "rows": [{"id": "a"}],
            "idempotencyKey": "batch-1",
        }

        c.lakehouse.query("analytics", "events", limit=10, snapshot_id="123")
        assert _seen["path"] == "/v1/lakehouse/namespaces/analytics/tables/events/query"
        assert json.loads(_seen["body"]) == {"limit": 10, "snapshotId": "123"}
        assert c.lakehouse.snapshots("analytics", "events") == {"ok": True}
    finally:
        srv.shutdown()


def test_ocs_namespace_routes_bucket_and_object_calls():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        assert c.ocs.create_bucket("media", quota_bytes=1024) == {"ok": True}
        assert _seen["method"] == "POST"
        assert _seen["path"] == "/v1/ocs/buckets"
        assert json.loads(_seen["body"]) == {"name": "media", "quotaBytes": 1024}

        assert c.ocs.put_object(
            "media", "a/b.txt", b"hello", content_type="text/plain"
        ) == {"ok": True}
        assert _seen["method"] == "PUT"
        assert _seen["path"] == "/v1/ocs/buckets/media/objects/a/b.txt"

        assert c.ocs.list_objects("media", prefix="a/", delimiter="/") == {"ok": True}
        assert _seen["path"].startswith("/v1/ocs/buckets/media/objects?")
        assert "prefix=a%2F" in _seen["path"]
        assert "delimiter=%2F" in _seen["path"]

        assert c.ocs.delete_bucket("media", force=True) == {"ok": True}
        assert _seen["path"] == "/v1/ocs/buckets/media?force=true"
    finally:
        srv.shutdown()


def test_lds_ngsi_ld_v1_standard_endpoints():
    srv = _server()
    try:
        base = f"http://127.0.0.1:{srv.server_port}"
        c = SynapseOneClient(base)
        out = c.lds.ngsi_list_entities(
            tenant="air-quality",
            entity_type="AirQualityObserved",
            q="pm25>=10",
            options="keyValues",
        )
        assert isinstance(out, list), out
        assert _seen["method"] == "GET"
        assert _seen["path"] == (
            "/ngsi-ld/v1/entities?type=AirQualityObserved&q=pm25%3E%3D10&options=keyValues"
        ), _seen
        assert _seen["headers"].get("NGSILD-Tenant") == "air-quality"
        assert _seen["headers"].get("Accept") == "application/ld+json"

        c.lds.ngsi_create_entity(
            {"id": "urn:ngsi-ld:AirQualityObserved:1", "type": "AirQualityObserved"},
            tenant="air-quality",
        )
        assert _seen["method"] == "POST"
        assert _seen["path"] == "/ngsi-ld/v1/entities"
        assert _seen["headers"].get("Content-Type") == "application/ld+json"

        c.lds.ngsi_update_entity_attrs(
            "urn:ngsi-ld:AirQualityObserved:1",
            {"pm25": {"type": "Property", "value": 20}},
            tenant="air-quality",
        )
        assert _seen["method"] == "PATCH"
        assert (
            _seen["path"]
            == "/ngsi-ld/v1/entities/urn%3Angsi-ld%3AAirQualityObserved%3A1/attrs"
        )
        assert _seen["headers"].get("Content-Type") == "application/merge-patch+json"

        c.lds.ngsi_upsert_entities(
            [{"id": "urn:ngsi-ld:AirQualityObserved:1", "type": "AirQualityObserved"}],
            tenant="air-quality",
            replace=True,
        )
        assert _seen["path"] == "/ngsi-ld/v1/entityOperations/upsert?options=replace"

        c.lds.ngsi_list_types(tenant="air-quality", details=True)
        assert _seen["path"] == "/ngsi-ld/v1/types?details=true"
    finally:
        srv.shutdown()
