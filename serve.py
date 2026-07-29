import http.server, socketserver, os, sys, functools
port=int(sys.argv[1]); root=sys.argv[2]
class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self,*a): pass
    def end_headers(self):
        self.send_header("Service-Worker-Allowed","/")
        super().end_headers()
os.chdir(root)
# emulate a GitHub Pages subdirectory
class Sub(H):
    def translate_path(self,p):
        if p.startswith("/routeboard/"): p=p[len("/routeboard"):]
        elif p=="/routeboard": p="/"
        return super().translate_path(p)
socketserver.TCPServer.allow_reuse_address=True
with socketserver.TCPServer(("127.0.0.1",port),Sub) as s: s.serve_forever()
