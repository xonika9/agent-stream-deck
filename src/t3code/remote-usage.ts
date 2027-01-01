// Runs inside the SSH host next to the shell reader. `server.getConfig` is only served over the T3
// WebSocket RPC, so this is a minimal stdlib WebSocket client bound to the runtime's loopback origin.
export const REMOTE_USAGE_READER = String.raw`
import base64, signal, socket, struct
def usage_number(value):
 return value if type(value) in (int, float) and abs(value) <= 9007199254740991 else None
def compact_usage(config):
 providers = config.get("providers") if isinstance(config, dict) else None
 if not isinstance(providers, list): raise ValueError("providers")
 result = []
 for provider in providers[:64]:
  if not isinstance(provider, dict) or not isinstance(provider.get("driver"), str) or len(provider["driver"]) > 64: continue
  limits = provider.get("usageLimits")
  if not isinstance(limits, dict): continue
  usage = {}
  if isinstance(limits.get("checkedAt"), str) and len(limits["checkedAt"]) <= 64: usage["checkedAt"] = limits["checkedAt"]
  if isinstance(limits.get("unavailable"), dict): usage["unavailable"] = {}
  windows = limits.get("windows")
  if isinstance(windows, list):
   usage["windows"] = []
   for window in windows[:32]:
    if not isinstance(window, dict) or not isinstance(window.get("id"), str) or len(window["id"]) > 128 or not isinstance(window.get("kind"), str) or len(window["kind"]) > 32: continue
    item = {"id": window["id"], "kind": window["kind"], "usedPercent": usage_number(window.get("usedPercent"))}
    if usage_number(window.get("windowDurationMins")) is not None: item["windowDurationMins"] = window["windowDurationMins"]
    if isinstance(window.get("resetsAt"), str) and len(window["resetsAt"]) <= 64: item["resetsAt"] = window["resetsAt"]
    usage["windows"].append(item)
  credits = limits.get("resetCredits")
  if isinstance(credits, dict): usage["resetCredits"] = {key: usage_number(credits.get(key)) for key in ("availableCount", "applicableCount")}
  result.append({"driver": provider["driver"], "usageLimits": usage})
 return {"providers": result}

def read_usage_config(token):
 ticket_request = urllib.request.Request(origin + "/api/auth/websocket-ticket", data=b"", method="POST", headers={"Authorization": "Bearer " + token})
 with opener.open(ticket_request, timeout=7) as response:
  raw = response.read(16385)
  if len(raw) > 16384: raise ValueError("ticket")
  ticket = json.loads(raw)["ticket"]
 if not isinstance(ticket, str) or not ticket: raise ValueError("ticket")
 url = urllib.parse.urlsplit(origin)
 if not url.hostname: raise ValueError("origin")
 port = 80 if url.port is None else url.port
 host = "[" + url.hostname + "]" if ":" in url.hostname else url.hostname
 host_header = host if port == 80 else host + ":" + str(port)
 connection = socket.create_connection((url.hostname, port), timeout=7)
 try:
  key = base64.b64encode(os.urandom(16)).decode()
  path = "/ws?" + urllib.parse.urlencode({"orchestrationProtocol": "2", "wsTicket": ticket})
  connection.sendall(("GET " + path + " HTTP/1.1\r\nHost: " + host_header + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
  buffer = bytearray()
  while b"\r\n\r\n" not in buffer:
   chunk = connection.recv(4096)
   if not chunk or len(buffer) > 16384: raise ValueError("handshake")
   buffer.extend(chunk)
  sep = buffer.index(b"\r\n\r\n")
  head = bytes(buffer[:sep])
  del buffer[:sep + 4]
  if not head.startswith(b"HTTP/1.1 101"): raise ValueError("handshake")
  def send(data, opcode=1):
   payload = data if isinstance(data, bytes) else data.encode()
   mask = os.urandom(4)
   size = len(payload)
   first = 0x80 | opcode
   header = bytes([first, 0x80 | size]) if size < 126 else bytes([first, 0x80 | 126]) + struct.pack(">H", size)
   connection.sendall(header + mask + bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload)))
  def take(size):
   while len(buffer) < size:
    chunk = connection.recv(65536)
    if not chunk: raise ValueError("closed")
    buffer.extend(chunk)
   value = bytes(buffer[:size])
   del buffer[:size]
   return value
  send(json.dumps({"_tag": "Request", "id": "1", "tag": "server.getConfig", "payload": {}, "headers": []}))
  message = bytearray()
  while True:
   first, second = take(2)
   if second & 0x80: raise ValueError("masked")
   size = second & 127
   if size == 126: size = struct.unpack(">H", take(2))[0]
   elif size == 127: size = struct.unpack(">Q", take(8))[0]
   opcode = first & 15
   if opcode == 8: raise ValueError("closed")
   if opcode == 9:
    if not first & 0x80 or size > 125: raise ValueError("ping")
    send(take(size), 10)
    continue
   if opcode == 10:
    if not first & 0x80 or size > 125: raise ValueError("pong")
    take(size)
    continue
   if len(message) + size > ${8 * 1024 * 1024}: raise ValueError("size")
   message.extend(take(size))
   if not first & 0x80: continue
   frame = json.loads(message)
   message.clear()
   if not isinstance(frame, dict): continue
   if frame.get("_tag") == "Ping":
    send('{"_tag":"Pong"}')
    continue
   if frame.get("_tag") != "Exit" or frame.get("requestId") != "1": continue
   exit = frame.get("exit")
   if not isinstance(exit, dict) or exit.get("_tag") != "Success": raise ValueError("exit")
   return compact_usage(exit.get("value"))
 finally:
  connection.close()

def read_usage(token):
 def deadline(*args): raise TimeoutError("usage deadline")
 previous = signal.signal(signal.SIGALRM, deadline)
 signal.setitimer(signal.ITIMER_REAL, 7)
 try: return read_usage_config(token)
 finally:
  signal.setitimer(signal.ITIMER_REAL, 0)
  signal.signal(signal.SIGALRM, previous)
`;
