"""AgentCore Runtime agent for cdkd integration testing (the code runtime).

AgentCore health-checks a runtime when it is created (CREATE_FAILED otherwise:
"The runtime failed its health check", measured go-to-k/cdkd#7855). This
runtime declares the MCP protocol, so it serves the MCP Streamable-HTTP
contract on 0.0.0.0:8000 at POST /mcp, and the HTTP contract on
0.0.0.0:8080 as well, with the Python stdlib only:
  POST :8000/mcp          -> 200 a JSON-RPC result (initialize answers an
                             InitializeResult and an Mcp-Session-Id header)
  GET  /ping (either port) -> 200 {"status":"Healthy"}
  POST :8080/invocations   -> 200 {"ok":true}
"""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _json(self, status, payload, headers=None):
        data = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._json(200, {"status": "Healthy"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length > 0 else b""
        if self.path.split("?")[0] != "/mcp":
            self._json(200, {"ok": True})
            return
        try:
            msg = json.loads(raw or b"{}")
        except ValueError:
            msg = {}
        method = msg.get("method")
        if "id" not in msg:
            # A notification (notifications/initialized): accepted, no body.
            self.send_response(202)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if method == "initialize":
            result = {
                "protocolVersion": "2025-03-26",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "cdkd-integ", "version": "1.0.0"},
            }
            self._json(
                200,
                {"jsonrpc": "2.0", "id": msg["id"], "result": result},
                {"Mcp-Session-Id": "cdkd-integ-session"},
            )
        elif method == "tools/list":
            self._json(200, {"jsonrpc": "2.0", "id": msg["id"], "result": {"tools": []}})
        else:
            self._json(200, {"jsonrpc": "2.0", "id": msg["id"], "result": {}})


def serve(port):
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()


threading.Thread(target=serve, args=(8080,), daemon=True).start()
serve(8000)
