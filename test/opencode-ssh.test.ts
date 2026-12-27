import assert from "node:assert/strict";
import test from "node:test";
import { parseSshTarget, sshCommonArgs, sshTunnelArgs, tokenize } from "../src/opencode/ssh.js";

test("parseSshTarget accepts plain hosts, users, ports, identities, and allowlisted options", () => {
  assert.deepEqual(parseSshTarget("remote-host"), { host: "remote-host", args: [] });
  assert.deepEqual(parseSshTarget("ssh remote-host"), { host: "remote-host", args: [] });
  assert.deepEqual(parseSshTarget("user@remote-host"), { host: "user@remote-host", args: [] });
  assert.deepEqual(parseSshTarget("-p 2222 remote-host"), { host: "remote-host", args: ["-p", "2222"] });
  assert.deepEqual(parseSshTarget("-p2222 remote-host"), { host: "remote-host", args: ["-p", "2222"] });
  assert.deepEqual(parseSshTarget('-i "/tmp/key with space" remote-host'), {
    host: "remote-host",
    args: ["-i", "/tmp/key with space"],
  });
  assert.deepEqual(parseSshTarget("ssh -p 1 -p 65535 -i id_key user@remote-host"), {
    host: "user@remote-host",
    args: ["-p", "1", "-p", "65535", "-i", "id_key"],
  });
  assert.deepEqual(parseSshTarget("-4 -C -a -6 [2001:db8::1]"), {
    host: "[2001:db8::1]",
    args: ["-4", "-C", "-a", "-6"],
  });
  for (const option of [
    "HostName=bastion.example.com",
    "User=deploy",
    "Port=2222",
    "IdentityFile=/tmp/id_ed25519",
    "IdentityAgent=/tmp/agent.sock",
    "IdentitiesOnly=yes",
    "ProxyJump=bastion",
    "ProxyCommand=nc %h %p",
    "ConnectTimeout=5",
    "AddressFamily=inet",
  ]) {
    assert.deepEqual(parseSshTarget(`-o "${option}" remote-host`), {
      host: "remote-host",
      args: ["-o", option],
    });
  }
  assert.deepEqual(parseSshTarget("-o proxycommand=nc remote-host"), {
    host: "remote-host",
    args: ["-o", "proxycommand=nc"],
  });
  assert.deepEqual(parseSshTarget("-oConnectTimeout=5 remote-host"), {
    host: "remote-host",
    args: ["-o", "ConnectTimeout=5"],
  });
});

test("parseSshTarget rejects command-executing and disallowed options", () => {
  for (const option of [
    "LocalCommand=/bin/sh -c id",
    "PermitLocalCommand=yes",
    "RemoteCommand=id",
    "StrictHostKeyChecking=no",
    "UserKnownHostsFile=/tmp/known_hosts",
  ]) {
    assert.throws(() => parseSshTarget(`-o "${option}" remote-host`), { message: "ssh-option" });
  }
  for (const input of [
    "-L 8080:127.0.0.1:80 remote-host",
    "-R 8080:127.0.0.1:80 remote-host",
    "-D 1080 remote-host",
    "-x remote-host",
    "-- remote-host",
    "-o",
    "-p",
  ]) {
    assert.throws(() => parseSshTarget(input), { message: "ssh-option" });
  }
});

test("parseSshTarget rejects leading-dash hostnames and malformed targets", () => {
  for (const input of ["-host", "ssh -host", "-p 22 --host"]) {
    assert.throws(() => parseSshTarget(input), /ssh-(?:option|host)/u);
  }
  for (const port of ["0", "65536", "-1", "abc", "22.5", "99999"]) {
    assert.throws(() => parseSshTarget(`-p ${port} remote-host`), /ssh-(?:port|option)/u);
  }
  for (const input of ["", "ssh", "remote host", "host;id", "host$(id)", "user:pass@remote-host", "a".repeat(513)]) {
    assert.throws(() => parseSshTarget(input), { message: "ssh-host" });
  }
  for (const input of ["remote-host\nother", "remote-host\0", "a".repeat(2049)]) {
    assert.throws(() => parseSshTarget(input), { message: "ssh-target" });
  }
  assert.throws(() => parseSshTarget('"remote-host'), { message: "ssh-quote" });
  assert.throws(() => parseSshTarget("-i 'unterminated remote-host"), { message: "ssh-quote" });
});

test("tokenize handles quoting and backslash escapes and rejects unclosed quotes", () => {
  assert.deepEqual(tokenize('ssh -i "/tmp/key with space" host'), ["ssh", "-i", "/tmp/key with space", "host"]);
  assert.deepEqual(tokenize("ssh -o 'ProxyCommand=nc %h %p' host"), ["ssh", "-o", "ProxyCommand=nc %h %p", "host"]);
  assert.deepEqual(tokenize("ssh -i /tmp/key\\ with\\ space host"), ["ssh", "-i", "/tmp/key with space", "host"]);
  assert.deepEqual(tokenize('"/tmp/my\\ key"'), ["/tmp/my key"]);
  assert.deepEqual(tokenize('a"b c"d'), ["ab cd"]);
  assert.deepEqual(tokenize("  a\tb  "), ["a", "b"]);
  assert.deepEqual(tokenize(""), []);
  assert.throws(() => tokenize('ssh "unterminated remote-host'), { message: "ssh-quote" });
  assert.throws(() => tokenize("ssh 'unterminated remote-host"), { message: "ssh-quote" });
});

test("SSH argument builders keep literal safety options", () => {
  assert.deepEqual(sshCommonArgs(["-p", "2222"]), [
    "-T",
    "-p",
    "2222",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=5",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=2",
    "-o",
    "RemoteCommand=none",
    "-o",
    "RequestTTY=no",
    "-o",
    "PermitLocalCommand=no",
  ]);
  assert.deepEqual(sshTunnelArgs(["-T"], "127.0.0.1:12345:127.0.0.1:5432", "remote-host"), [
    "-T",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-L",
    "127.0.0.1:12345:127.0.0.1:5432",
    "-N",
    "remote-host",
  ]);
});
