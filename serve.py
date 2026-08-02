import http.server, socketserver, os, sys, threading

# Usage: serve.py <port|0> <root> [run_id]
#   port 0  -> OS-assigned free port, printed as "PORT=<n>" on stdout
#   run_id  -> served at /__test-run-id and as the X-RB-Run-Id header, so a
#              client can prove it is talking to THIS server and not a stale
#              one that happens to be listening on the same port.
port = int(sys.argv[1])
root = sys.argv[2]
run_id = sys.argv[3] if len(sys.argv) > 3 else ""

class Sub(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("Service-Worker-Allowed", "/")
        if run_id:
            self.send_header("X-RB-Run-Id", run_id)
        super().end_headers()

    def do_GET(self):
        if run_id and self.path.split("?")[0] == "/__test-run-id":
            body = run_id.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    # emulate a GitHub Pages subdirectory
    def translate_path(self, p):
        if p.startswith("/routeboard/"):
            p = p[len("/routeboard"):]
        elif p == "/routeboard":
            p = "/"
        return super().translate_path(p)

os.chdir(root)

# Threaded: a single-threaded server serialises requests, and browsers hold
# keep-alive connections open. (Note: threading alone did NOT fix the observed
# service-worker failure -- it is kept because serialising a browser's requests
# is fragile regardless, not because it was the cause.)
class Threaded(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

with Threaded(("127.0.0.1", port), Sub) as s:
    print("PORT=%d" % s.server_address[1], flush=True)
    if run_id:
        print("RUNID=%s" % run_id, flush=True)
    s.serve_forever()
