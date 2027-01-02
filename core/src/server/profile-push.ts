import { randomBytes } from "node:crypto";
import { toIsoTimestampUtc, type OspInstanceProfile } from "@anyscreendive/protocol";

export interface ProfilePushCompletion {
  readonly profiles: readonly OspInstanceProfile[];
  readonly importedCount: number;
  readonly skippedCount: number;
  readonly sourceHost: string;
  readonly completedAt: string;
}

export interface ProfilePushTicketRecord {
  readonly ticketId: string;
  readonly pluginId: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  claimed?: boolean;
  consumed: boolean;
  completion?: ProfilePushCompletion;
}

export interface ProfilePushScriptOptions {
  readonly host: string;
  readonly port: number;
  readonly protocol: "http" | "https";
  readonly pluginId?: string;
  readonly caPemSha256?: string | null;
}

const TICKET_TTL_MS = 5 * 60 * 1000;
const MAX_TICKETS = 128;

export class ProfilePushTicketStore {
  private readonly tickets = new Map<string, ProfilePushTicketRecord>();
  private readonly ttlMs: number;
  private readonly nowMs: () => number;

  constructor(opts: { ttlMs?: number; nowMs?: () => number } = {}) {
    this.ttlMs = Math.max(1_000, opts.ttlMs ?? TICKET_TTL_MS);
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  issue(pluginId: string): { ticketId: string; expiresAt: string } {
    this.prune();
    if (this.tickets.size >= MAX_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (oldest !== undefined) this.tickets.delete(oldest);
    }
    const ticketId = randomBytes(24).toString("base64url");
    const createdAtMs = this.nowMs();
    const expiresAtMs = createdAtMs + this.ttlMs;
    this.tickets.set(ticketId, { ticketId, pluginId, createdAtMs, expiresAtMs, consumed: false });
    return { ticketId, expiresAt: toIsoTimestampUtc(expiresAtMs) };
  }

  peek(ticketId: string | null | undefined, expectedPluginId?: string): ProfilePushTicketRecord | null {
    if (!ticketId || !ticketId.trim()) return null;
    this.prune();
    const rec = this.tickets.get(ticketId.trim());
    if (!rec) return null;
    if (expectedPluginId && rec.pluginId !== expectedPluginId) return null;
    if (rec.consumed || rec.claimed || rec.expiresAtMs <= this.nowMs()) return null;
    return rec;
  }

  /** Synchronously claims a single-use ticket to eliminate TOCTOU replay across concurrent uploads. */
  claim(ticketId: string | null | undefined, expectedPluginId?: string): ProfilePushTicketRecord | null {
    const rec = this.peek(ticketId, expectedPluginId);
    if (!rec) return null;
    rec.claimed = true;
    return rec;
  }

  getStatus(
    pluginId: string,
    ticketId: string,
  ):
    | { state: "pending"; expiresAt: string }
    | { state: "completed"; completion: ProfilePushCompletion }
    | { state: "expired" }
    | { state: "not_found" } {
    const rec = this.tickets.get(ticketId.trim());
    if (!rec || rec.pluginId !== pluginId) return { state: "not_found" };
    if (rec.consumed && rec.completion) return { state: "completed", completion: rec.completion };
    if (rec.expiresAtMs <= this.nowMs()) return { state: "expired" };
    return { state: "pending", expiresAt: toIsoTimestampUtc(rec.expiresAtMs) };
  }

  consume(ticketId: string, completion: Omit<ProfilePushCompletion, "completedAt">): ProfilePushTicketRecord | null {
    if (!ticketId || !ticketId.trim()) return null;
    this.prune();
    const rec = this.tickets.get(ticketId.trim());
    if (!rec || rec.consumed || rec.expiresAtMs <= this.nowMs()) return null;
    rec.claimed = true;
    rec.consumed = true;
    rec.completion = { ...completion, completedAt: toIsoTimestampUtc(this.nowMs()) };
    return rec;
  }

  private prune(): void {
    const now = this.nowMs();
    for (const [id, rec] of this.tickets) {
      if (rec.expiresAtMs + this.ttlMs <= now) this.tickets.delete(id);
    }
  }
}

function normalizeFpHex(raw: string | null | undefined): string {
  const hex = (raw ?? "").replace(/[:\s]/g, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : "";
}

function formatBaseUrl(protocol: "http" | "https", host: string, port: number): string {
  const cleanHost = host.trim();
  const portPart = (protocol === "https" && port === 443) || (protocol === "http" && port === 80) ? "" : `:${port}`;
  return `${protocol}://${cleanHost}${portPart}`;
}

export function buildProfilePushCommands(opts: ProfilePushScriptOptions & { ticketId: string }): {
  shell: string;
  powershell: string;
  scriptProto: "http" | "https";
} {
  const scriptProto: "http" | "https" = opts.protocol;
  const base = formatBaseUrl(scriptProto, opts.host, opts.port);
  const safeTicket = opts.ticketId.replaceAll("'", "'\\''");
  const pluginParam = opts.pluginId && opts.pluginId !== "chrome-cdp" ? `?pluginId=${encodeURIComponent(opts.pluginId)}` : "";
  return {
    scriptProto,
    shell: `curl -fsSL '${base}/profiles/push.sh${pluginParam}' | bash -s -- '${safeTicket}'`,
    powershell: `& ([scriptblock]::Create((irm '${base}/profiles/push.ps1${pluginParam}'))) '${safeTicket}'`,
  };
}

/**
 * Parameterless zero-CLI shell script for macOS (sqlite3 + security + perl + openssl)
 * and Linux (python3 + v10 peanuts / v11 secret-tool).
 * Reads `Local State` metadata + avatars (<= 96 KB) and uploads each Chrome profile separately.
 */
export function renderProfilePushShellScript(opts: ProfilePushScriptOptions): string {
  const fpHex = normalizeFpHex(opts.caPemSha256);
  const pluginId = (opts.pluginId?.trim() || "chrome-cdp").replace(/[^A-Za-z0-9._-]/g, "") || "chrome-cdp";
  const uploadBase = formatBaseUrl(opts.protocol, opts.host, opts.port);
  const caUrl = `http://${opts.host.trim()}:${opts.port}/tls/ca.crt`;
  const uploadUrl = `${uploadBase}/api/v1/plugins/${encodeURIComponent(pluginId)}/profiles/push`;
  const psCaUrl = caUrl.replaceAll("'", "''");
  const psUploadUrl = uploadUrl.replaceAll("'", "''");

  return `#!/usr/bin/env bash
set -euo pipefail

TICKET="\${1:-}"
if [ -z "$TICKET" ]; then
  echo "用法 / Usage: curl -fsSL '...' | bash -s -- '<ticket>'" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
chmod 700 "$TMP_DIR"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

TMP_JSON="$TMP_DIR/payload.json"
TMP_CA="$TMP_DIR/ca.crt"
CURL_CA_ARGS=()

${
  fpHex
    ? `EXPECTED_CA_SHA256='${fpHex}'
curl -fsSL '${caUrl.replaceAll("'", "'\\''")}' -o "$TMP_CA"
if command -v shasum >/dev/null 2>&1; then
  echo "\${EXPECTED_CA_SHA256}  \${TMP_CA}" | shasum -a 256 -c - >/dev/null
elif command -v sha256sum >/dev/null 2>&1; then
  echo "\${EXPECTED_CA_SHA256}  \${TMP_CA}" | sha256sum -c - >/dev/null
else
  echo "ERROR: shasum or sha256sum is required to verify server CA fingerprint." >&2
  exit 1
fi
CURL_CA_ARGS=(--cacert "$TMP_CA")`
    : `# Using system-trusted TLS certificate`
}

OS="$(uname -s)"
HOST_LABEL="$(hostname 2>/dev/null || echo unknown)"

if [ "$OS" = "Darwin" ]; then
  for bin in /usr/bin/sqlite3 /usr/bin/perl /usr/bin/openssl; do
    if [ ! -x "$bin" ]; then echo "ERROR: Missing $bin" >&2; exit 1; fi
  done
  SAFE_PW="\${ASD_TEST_CHROME_PASSWORD:-}"
  if [ -z "$SAFE_PW" ]; then
    echo "正在读取 macOS 钥匙串中的 Chrome Safe Storage（若弹窗请点击允许）..."
    SAFE_PW="$(/usr/bin/security find-generic-password -w -s 'Chrome Safe Storage')"
  fi
  TMP_PW="$TMP_DIR/pw"
  printf '%s' "$SAFE_PW" > "$TMP_PW"
  chmod 600 "$TMP_PW"

  /usr/bin/perl -e '
    use strict;
    use warnings;
    use Digest::SHA qw(hmac_sha1 sha256);
    use Encode qw(decode);
    use File::Basename qw(basename);
    use File::Copy qw(copy);
    use File::Spec;
    use JSON::PP qw(decode_json);
    use MIME::Base64 qw(encode_base64);

    my ($tmp_dir, $pw_file, $out_json, $host_label) = @ARGV;
    my $pw = do { open my $pfh, "<", $pw_file or die "open pw: $!"; local $/; <$pfh> };

    sub pbkdf2_sha1 {
      my ($pass, $salt, $iter, $dklen) = @_;
      my $u = hmac_sha1($salt . pack("N", 1), $pass);
      my $t = $u;
      for (2 .. $iter) {
        $u = hmac_sha1($u, $pass);
        $t ^= $u;
      }
      return substr($t, 0, $dklen);
    }
    sub json_esc {
      my ($s) = @_;
      $s = "" unless defined $s;
      $s =~ s/\\\\/\\\\\\\\/g;
      $s =~ s/"/\\\\"/g;
      $s =~ s/\\x08/\\\\b/g;
      $s =~ s/\\x0c/\\\\f/g;
      $s =~ s/\\n/\\\\n/g;
      $s =~ s/\\r/\\\\r/g;
      $s =~ s/\\t/\\\\t/g;
      $s =~ s/([\\x00-\\x1f])/sprintf("\\\\u%04x", ord($1))/ge;
      return "\\"" . $s . "\\"";
    }
    sub read_avatar {
      my ($path) = @_;
      return "" unless -f $path;
      my $sz = -s $path;
      return "" if !$sz || $sz > 98304;
      my $raw = do { open my $af, "<", $path or return ""; binmode $af; local $/; <$af> };
      return "" unless defined $raw && length($raw) >= 12;
      my $mime = "";
      if (substr($raw, 0, 4) eq "\\x89PNG") { $mime = "image/png"; }
      elsif (substr($raw, 0, 3) eq "\\xff\\xd8\\xff") { $mime = "image/jpeg"; }
      elsif (substr($raw, 0, 4) eq "RIFF" && substr($raw, 8, 4) eq "WEBP") { $mime = "image/webp"; }
      return "" unless $mime;
      my $url = "data:$mime;base64," . encode_base64($raw, "");
      return length($url) <= 140000 ? $url : "";
    }

    my $key_hex = unpack("H*", pbkdf2_sha1($pw, "saltysalt", 1003, 16));
    my $root = $ENV{CHROME_USER_DATA_DIR} || File::Spec->catdir($ENV{HOME}, "Library", "Application Support", "Google", "Chrome");
    my $info_cache = {};
    my $ls_path = File::Spec->catfile($root, "Local State");
    if (-f $ls_path) {
      eval {
        my $raw_ls = do { open my $lf, "<", $ls_path or die; local $/; <$lf> };
        my $ls = decode_json($raw_ls);
        if (ref($ls) eq "HASH" && ref($ls->{profile}) eq "HASH" && ref($ls->{profile}{info_cache}) eq "HASH") {
          $info_cache = $ls->{profile}{info_cache};
        }
      };
    }

    my %cand = map { $_ => 1 } keys %$info_cache;
    if (-d $root) {
      opendir(my $dh, $root) or die "opendir $root: $!";
      for my $e (readdir($dh)) { $cand{$e} = 1 if $e eq "Default" || $e =~ /^Profile \\d+$/; }
      closedir($dh);
    }
    my @profiles = sort keys %cand;
    my $now = time();
    my $webkit_off = 11644473600;
    my @prof_json = ();
    my $profile_count = 0;
    my $total_cookies = 0;
    my $decrypted = 0;
    my $failed = 0;
    my $ct_file = File::Spec->catfile($tmp_dir, "ct.bin");
    my $pt_file = File::Spec->catfile($tmp_dir, "pt.bin");

    for my $prof (@profiles) {
      my $pdir = File::Spec->catdir($root, $prof);
      my $p1 = File::Spec->catfile($pdir, "Cookies");
      my $p2 = File::Spec->catfile($pdir, "Network", "Cookies");
      my $db = -f $p1 ? $p1 : (-f $p2 ? $p2 : "");
      next unless $db;
      $profile_count++;
      my $info = ref($info_cache->{$prof}) eq "HASH" ? $info_cache->{$prof} : {};
      my $raw_name = defined $info->{name} ? "$info->{name}" : "";
      my $gaia_name = defined $info->{gaia_name} ? "$info->{gaia_name}" : "";
      my $email = defined $info->{user_name} ? "$info->{user_name}" : "";
      $raw_name =~ s/^\\s+|\\s+$//g; $gaia_name =~ s/^\\s+|\\s+$//g; $email =~ s/^\\s+|\\s+$//g;
      my $display = ($raw_name && $raw_name ne "Person 1") ? $raw_name : ($gaia_name || $raw_name || $prof);
      my $pic = defined $info->{gaia_picture_file_name} ? basename("$info->{gaia_picture_file_name}") : "";
      my $avatar = $pic ? read_avatar(File::Spec->catfile($pdir, $pic)) : "";
      $avatar = read_avatar(File::Spec->catfile($pdir, "Google Profile Picture.png")) unless length($avatar);

      my $dst = File::Spec->catfile($tmp_dir, "c_$profile_count.db");
      copy($db, $dst) or next;
      for my $sfx ("-wal", "-shm") { copy("$db$sfx", "$dst$sfx") if -f "$db$sfx"; }
      my $ver_raw = \`/usr/bin/sqlite3 "$dst" "SELECT value FROM meta WHERE key=\\x27version\\x27;" 2>/dev/null\`;
      my $db_ver = int($ver_raw || 0);
      my $sep = "\\x1f";
      my $sql = "SELECT name, host_key, path, expires_utc, has_expires, is_secure, is_httponly, samesite, COALESCE(top_frame_site_key,\\x27\\x27), COALESCE(has_cross_site_ancestor,0), COALESCE(value,\\x27\\x27), hex(encrypted_value) FROM cookies;";
      my @items = ();
      open my $fh, "-|", "/usr/bin/sqlite3", "-separator", $sep, $dst, $sql or next;
      while (my $line = <$fh>) {
        chomp $line;
        my @c = split(/\\x1f/, $line, -1);
        next if @c < 12;
        my ($name, $host, $path, $exp_utc, $has_exp, $sec, $http_only, $ss, $tfs, $hcsa, $plain, $enc_hex) = @c;
        next unless length($name) && length($host);
        my $exp_unix = undef;
        if ($has_exp && $exp_utc > 0) {
          $exp_unix = int($exp_utc / 1000000) - $webkit_off;
          next if $exp_unix <= $now;
        }
        my $val = $plain;
        if (!length($val) && length($enc_hex) > 6) {
          my $raw_enc = pack("H*", $enc_hex);
          my $prefix = substr($raw_enc, 0, 3);
          if ($prefix ne "v10" && $prefix ne "v11") { $failed++; next; }
          my $ct = substr($raw_enc, 3);
          if (length($ct) == 0 || length($ct) % 16 != 0) { $failed++; next; }
          open my $cfh, ">", $ct_file or next; binmode $cfh; print $cfh $ct; close $cfh;
          my $rc = system("/usr/bin/openssl", "enc", "-aes-128-cbc", "-d", "-nopad", "-K", $key_hex, "-iv", "20202020202020202020202020202020", "-in", $ct_file, "-out", $pt_file);
          if ($rc != 0) { $failed++; next; }
          my $pt = do { open my $pf, "<", $pt_file or next; binmode $pf; local $/; <$pf> };
          next unless defined $pt && length($pt) > 0;
          my $pad = ord(substr($pt, -1));
          if ($pad < 1 || $pad > 16 || $pad > length($pt)) { $failed++; next; }
          $pt = substr($pt, 0, length($pt) - $pad);
          if ($db_ver >= 24) {
            my $h = sha256($host);
            if (length($pt) < 32 || substr($pt, 0, 32) ne $h) { $failed++; next; }
            $pt = substr($pt, 32);
          }
          $val = eval { decode("UTF-8", $pt, 1) };
          if (!defined $val) { $failed++; next; }
          $decrypted++;
        }
        $path = "/" unless length($path) && substr($path, 0, 1) eq "/";
        my $obj = "{\\"name\\":" . json_esc($name) . ",\\"value\\":" . json_esc($val);
        if (substr($host, 0, 1) eq ".") { $obj .= ",\\"domain\\":" . json_esc($host); }
        else { $obj .= ",\\"url\\":" . json_esc(($sec ? "https" : "http") . "://$host$path"); }
        $obj .= ",\\"path\\":" . json_esc($path) . ",\\"secure\\":" . ($sec ? "true" : "false") . ",\\"httpOnly\\":" . ($http_only ? "true" : "false");
        $obj .= ",\\"expires\\":" . $exp_unix if defined $exp_unix;
        if ($ss == 1) { $obj .= ",\\"sameSite\\":\\"Lax\\""; }
        elsif ($ss == 2) { $obj .= ",\\"sameSite\\":\\"Strict\\""; }
        elsif ($ss == 0 && $sec) { $obj .= ",\\"sameSite\\":\\"None\\""; }
        if (length($tfs) && $sec) {
          $obj .= ",\\"partitionKey\\":{\\"topLevelSite\\":" . json_esc($tfs) . ",\\"hasCrossSiteAncestor\\":" . ($hcsa ? "true" : "false") . "}";
        }
        $obj .= "}";
        push @items, $obj;
      }
      close $fh;
      $total_cookies += scalar(@items);
      my $pobj = "{\\"name\\":" . json_esc($display) . ",\\"directoryName\\":" . json_esc($prof);
      $pobj .= ",\\"accountEmail\\":" . json_esc($email) if length($email);
      $pobj .= ",\\"avatarDataUrl\\":" . json_esc($avatar) if length($avatar);
      $pobj .= ",\\"sourceHost\\":" . json_esc($host_label);
      $pobj .= ",\\"cookies\\":[" . join(",", @items) . "]}";
      push @prof_json, $pobj;
    }

    open my $ofh, ">:encoding(UTF-8)", $out_json or die "open out: $!";
    print $ofh "{\\"sourceHost\\":" . json_esc($host_label) . ",\\"profiles\\":[" . join(",", @prof_json) . "]}";
    close $ofh;
    print "已扫描 " . scalar(@prof_json) . " 个 Profile，解密 " . $decrypted . " 条 Cookie（跳过解密失败 " . $failed . " 条），共准备上传 " . $total_cookies . " 条...\\n";
  ' "$TMP_DIR" "$TMP_PW" "$TMP_JSON" "$HOST_LABEL"
else
  python3 - "$TMP_DIR" "$TMP_JSON" "$HOST_LABEL" <<'PYEOF'
import base64, hashlib, json, os, shutil, sqlite3, subprocess, sys, time
tmp_dir, out_json, host_label = sys.argv[1], sys.argv[2], sys.argv[3]
roots = [os.environ["CHROME_USER_DATA_DIR"]] if os.environ.get("CHROME_USER_DATA_DIR") else [
    os.path.expanduser("~/.config/google-chrome"),
    os.path.expanduser("~/.config/chromium"),
]
def derive(pw): return hashlib.pbkdf2_hmac("sha1", pw.encode("utf-8"), b"saltysalt", 1, 16)
key_v10 = derive("peanuts")
key_v11 = None
def get_v11():
    global key_v11
    if key_v11 is None:
        r = subprocess.run(["secret-tool", "lookup", "application", "chrome"], capture_output=True, text=True)
        key_v11 = derive(r.stdout.strip()) if r.returncode == 0 and r.stdout.strip() else False
    return key_v11 or None
def read_avatar(p):
    if not os.path.isfile(p): return None
    try:
        sz = os.path.getsize(p)
        if sz <= 0 or sz > 98304: return None
        raw = open(p, "rb").read()
        if raw[:4] == b"\\x89PNG": mime = "image/png"
        elif raw[:3] == b"\\xff\\xd8\\xff": mime = "image/jpeg"
        elif raw[:4] == b"RIFF" and raw[8:12] == b"WEBP": mime = "image/webp"
        else: return None
        u = f"data:{mime};base64," + base64.b64encode(raw).decode("ascii")
        return u if len(u) <= 140000 else None
    except Exception: return None
def decrypt_cbc(enc, key, host, db_ver):
    ct = enc[3:]
    if not ct or len(ct) % 16 != 0: return None
    r = subprocess.run(["openssl", "enc", "-aes-128-cbc", "-d", "-nopad", "-K", key.hex(), "-iv", "20"*16], input=ct, capture_output=True)
    if r.returncode != 0 or not r.stdout: return None
    pt = r.stdout
    pad = pt[-1]
    if pad < 1 or pad > 16 or pad > len(pt): return None
    pt = pt[:-pad]
    if db_ver >= 24:
        h = hashlib.sha256(host.encode("utf-8")).digest()
        if len(pt) < 32 or pt[:32] != h: return None
        pt = pt[32:]
    try: return pt.decode("utf-8")
    except Exception: return None
now = time.time()
profiles_out, total_cookies, dec_count, fail_count = [], 0, 0, 0
for root in roots:
    if not os.path.isdir(root): continue
    info_cache = {}
    ls = os.path.join(root, "Local State")
    if os.path.isfile(ls):
        try: info_cache = json.load(open(ls, encoding="utf-8")).get("profile", {}).get("info_cache", {}) or {}
        except Exception: info_cache = {}
    cands = set(info_cache.keys()) | {e for e in os.listdir(root) if e == "Default" or e.startswith("Profile ")}
    for entry in sorted(cands):
        pdir = os.path.join(root, entry)
        p1, p2 = os.path.join(pdir, "Cookies"), os.path.join(pdir, "Network", "Cookies")
        db = p1 if os.path.isfile(p1) else (p2 if os.path.isfile(p2) else "")
        if not db: continue
        info = info_cache.get(entry) or {}
        raw_name, gaia_name = str(info.get("name") or "").strip(), str(info.get("gaia_name") or "").strip()
        email = str(info.get("user_name") or "").strip()
        display = (raw_name if raw_name and raw_name != "Person 1" else "") or gaia_name or raw_name or entry
        pic = os.path.basename(str(info.get("gaia_picture_file_name") or "").strip())
        avatar = (read_avatar(os.path.join(pdir, pic)) if pic else None) or read_avatar(os.path.join(pdir, "Google Profile Picture.png"))
        dst = os.path.join(tmp_dir, f"c_{len(profiles_out)+1}.db")
        shutil.copy2(db, dst)
        for sfx in ("-wal", "-shm"):
            if os.path.isfile(db + sfx): shutil.copy2(db + sfx, dst + sfx)
        con = sqlite3.connect(dst)
        cur = con.cursor()
        row = cur.execute("SELECT value FROM meta WHERE key='version'").fetchone()
        db_ver = int(row[0]) if row and row[0] else 0
        items = []
        for r in cur.execute("SELECT name, host_key, path, expires_utc, has_expires, is_secure, is_httponly, samesite, COALESCE(top_frame_site_key,''), COALESCE(has_cross_site_ancestor,0), COALESCE(value,''), encrypted_value FROM cookies"):
            name, host, cpath, exp_utc, has_exp, sec, ho, ss, tfs, hcsa, val, enc = r
            if not name or not host: continue
            exp_unix = None
            if has_exp and exp_utc and exp_utc > 0:
                exp_unix = int(exp_utc / 1_000_000) - 11_644_473_600
                if exp_unix <= now: continue
            if not val and enc:
                if enc[:3] == b"v10": val = decrypt_cbc(enc, key_v10, host, db_ver)
                elif enc[:3] == b"v11":
                    kv = get_v11()
                    val = decrypt_cbc(enc, kv, host, db_ver) if kv else None
                else: val = None
                if val is None: fail_count += 1; continue
                dec_count += 1
            cpath = cpath if cpath and cpath.startswith("/") else "/"
            obj = {"name": name, "value": val, "path": cpath, "secure": bool(sec), "httpOnly": bool(ho)}
            if host.startswith("."): obj["domain"] = host
            else: obj["url"] = f"{'https' if sec else 'http'}://{host}{cpath}"
            if exp_unix is not None: obj["expires"] = exp_unix
            if ss == 1: obj["sameSite"] = "Lax"
            elif ss == 2: obj["sameSite"] = "Strict"
            elif ss == 0 and sec: obj["sameSite"] = "None"
            if tfs and sec: obj["partitionKey"] = {"topLevelSite": tfs, "hasCrossSiteAncestor": bool(hcsa)}
            items.append(obj)
        con.close()
        total_cookies += len(items)
        pobj = {"name": display, "directoryName": entry, "sourceHost": host_label, "cookies": items}
        if email: pobj["accountEmail"] = email
        if avatar: pobj["avatarDataUrl"] = avatar
        profiles_out.append(pobj)
    if profiles_out: break
with open(out_json, "w", encoding="utf-8") as f:
    json.dump({"sourceHost": host_label, "profiles": profiles_out}, f)
print(f"已扫描 {len(profiles_out)} 个 Profile，解密 {dec_count} 条 Cookie（跳过解密失败 {fail_count} 条），共准备上传 {total_cookies} 条...")
PYEOF
fi

RESP="$(curl -fsS \${CURL_CA_ARGS[@]+"\${CURL_CA_ARGS[@]}"} \\
  -X POST \\
  -H "Content-Type: application/json" \\
  -H "X-Profile-Push-Ticket: $TICKET" \\
  --data-binary "@$TMP_JSON" \\
  '${uploadUrl.replaceAll("'", "'\\''")}')"
echo "完成 / Done: $RESP"
`;
}

/**
 * Parameterless zero-CLI PowerShell script for Windows 10/11.
 * Scans Local State + avatars (<= 96 KB) and uploads each Chrome profile independently.
 */
export function renderProfilePushPowerShellScript(opts: ProfilePushScriptOptions): string {
  const fpHex = normalizeFpHex(opts.caPemSha256);
  const pluginId = (opts.pluginId?.trim() || "chrome-cdp").replace(/[^A-Za-z0-9._-]/g, "") || "chrome-cdp";
  const uploadBase = formatBaseUrl(opts.protocol, opts.host, opts.port);
  const caUrl = `http://${opts.host.trim()}:${opts.port}/tls/ca.crt`;
  const uploadUrl = `${uploadBase}/api/v1/plugins/${encodeURIComponent(pluginId)}/profiles/push`;
  const psCaUrl = caUrl.replaceAll("'", "''");
  const psUploadUrl = uploadUrl.replaceAll("'", "''");

  return `param([Parameter(Mandatory=$true)][string]$Ticket)
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Security
Add-Type -AssemblyName System.Net.Http
$csharp = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class AsdWinChrome {
  [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
  static extern int sqlite3_open_v2(byte[] filename, out IntPtr db, int flags, IntPtr vfs);
  [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
  static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int nByte, out IntPtr stmt, IntPtr tail);
  [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
  static extern int sqlite3_step(IntPtr stmt);
  [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
  static extern IntPtr sqlite3_column_text(IntPtr stmt, int col);
  [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
  static extern long sqlite3_column_int64(IntPtr stmt, int col);
  [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
  static extern IntPtr sqlite3_column_blob(IntPtr stmt, int col);
  [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
  static extern int sqlite3_column_bytes(IntPtr stmt, int col);
  [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
  static extern int sqlite3_finalize(IntPtr stmt);
  [DllImport("winsqlite3.dll", CallingConvention = CallingConvention.Cdecl)]
  static extern int sqlite3_close(IntPtr db);

  [DllImport("bcrypt.dll")] static extern int BCryptOpenAlgorithmProvider(out IntPtr alg, [MarshalAs(UnmanagedType.LPWStr)] string id, string impl, int flags);
  [DllImport("bcrypt.dll")] static extern int BCryptSetProperty(IntPtr obj, [MarshalAs(UnmanagedType.LPWStr)] string prop, byte[] val, int cb, int flags);
  [DllImport("bcrypt.dll")] static extern int BCryptGenerateSymmetricKey(IntPtr alg, out IntPtr key, IntPtr obj, int cbObj, byte[] secret, int cbSecret, int flags);
  [DllImport("bcrypt.dll")] static extern int BCryptDecrypt(IntPtr key, byte[] input, int cbInput, ref BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO info, byte[] iv, int cbIv, byte[] output, int cbOutput, out int cbResult, int flags);
  [DllImport("bcrypt.dll")] static extern int BCryptDestroyKey(IntPtr key);
  [DllImport("bcrypt.dll")] static extern int BCryptCloseAlgorithmProvider(IntPtr alg, int flags);

  [StructLayout(LayoutKind.Sequential)]
  struct BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO {
    public int cbSize, dwInfoVersion;
    public IntPtr pbNonce; public int cbNonce;
    public IntPtr pbAuthData; public int cbAuthData;
    public IntPtr pbTag; public int cbTag;
    public IntPtr pbMacContext; public int cbMacContext;
    public int cbAAD; public long cbData; public int dwFlags;
  }

  static string ColStr(IntPtr stmt, int col) {
    IntPtr p = sqlite3_column_text(stmt, col);
    if (p == IntPtr.Zero) return "";
    int len = 0; while (Marshal.ReadByte(p, len) != 0) len++;
    byte[] buf = new byte[len]; Marshal.Copy(p, buf, 0, len);
    return Encoding.UTF8.GetString(buf);
  }

  public static byte[] DecryptGcm(byte[] keyBytes, byte[] nonce, byte[] ct, byte[] tag) {
    IntPtr alg = IntPtr.Zero, key = IntPtr.Zero;
    GCHandle hN = GCHandle.Alloc(nonce, GCHandleType.Pinned);
    GCHandle hT = GCHandle.Alloc(tag, GCHandleType.Pinned);
    try {
      if (BCryptOpenAlgorithmProvider(out alg, "AES", null, 0) != 0) return null;
      byte[] mode = Encoding.Unicode.GetBytes("ChainingModeGCM\\0");
      if (BCryptSetProperty(alg, "ChainingMode", mode, mode.Length, 0) != 0) return null;
      if (BCryptGenerateSymmetricKey(alg, out key, IntPtr.Zero, 0, keyBytes, keyBytes.Length, 0) != 0) return null;
      var info = new BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO();
      info.cbSize = Marshal.SizeOf(typeof(BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO));
      info.dwInfoVersion = 1;
      info.pbNonce = hN.AddrOfPinnedObject(); info.cbNonce = nonce.Length;
      info.pbTag = hT.AddrOfPinnedObject(); info.cbTag = tag.Length;
      byte[] pt = new byte[ct.Length]; int outLen = 0;
      if (BCryptDecrypt(key, ct, ct.Length, ref info, null, 0, pt, pt.Length, out outLen, 0) != 0) return null;
      Array.Resize(ref pt, outLen);
      return pt;
    } finally {
      hN.Free(); hT.Free();
      if (key != IntPtr.Zero) BCryptDestroyKey(key);
      if (alg != IntPtr.Zero) BCryptCloseAlgorithmProvider(alg, 0);
    }
  }

  public static int ReadDbVersion(string path) {
    IntPtr db; if (sqlite3_open_v2(Encoding.UTF8.GetBytes(path + "\\0"), out db, 1, IntPtr.Zero) != 0) return 0;
    try {
      IntPtr stmt; if (sqlite3_prepare_v2(db, Encoding.UTF8.GetBytes("SELECT value FROM meta WHERE key='version'\\0"), -1, out stmt, IntPtr.Zero) != 0) return 0;
      try { return sqlite3_step(stmt) == 100 ? int.Parse(ColStr(stmt, 0)) : 0; } catch { return 0; } finally { sqlite3_finalize(stmt); }
    } finally { sqlite3_close(db); }
  }

  public static List<Dictionary<string, object>> ReadRows(string path, byte[] key, int dbVer, out int skippedV20, out int failed) {
    skippedV20 = 0; failed = 0;
    var list = new List<Dictionary<string, object>>();
    IntPtr db; if (sqlite3_open_v2(Encoding.UTF8.GetBytes(path + "\\0"), out db, 1, IntPtr.Zero) != 0) return list;
    try {
      byte[] sql = Encoding.UTF8.GetBytes("SELECT name, host_key, path, expires_utc, has_expires, is_secure, is_httponly, samesite, COALESCE(value,''), encrypted_value FROM cookies\\0");
      IntPtr stmt; if (sqlite3_prepare_v2(db, sql, -1, out stmt, IntPtr.Zero) != 0) return list;
      long nowUnix = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
      try {
        while (sqlite3_step(stmt) == 100) {
          string name = ColStr(stmt, 0), host = ColStr(stmt, 1), cpath = ColStr(stmt, 2);
          if (string.IsNullOrEmpty(name) || string.IsNullOrEmpty(host)) continue;
          long expUtc = sqlite3_column_int64(stmt, 3); long hasExp = sqlite3_column_int64(stmt, 4);
          long sec = sqlite3_column_int64(stmt, 5); long ho = sqlite3_column_int64(stmt, 6);
          long ss = sqlite3_column_int64(stmt, 7); string val = ColStr(stmt, 8);
          long? expUnix = null;
          if (hasExp != 0 && expUtc > 0) {
            expUnix = (expUtc / 1000000L) - 11644473600L;
            if (expUnix <= nowUnix) continue;
          }
          int encLen = sqlite3_column_bytes(stmt, 9);
          if (string.IsNullOrEmpty(val) && encLen > 3) {
            byte[] enc = new byte[encLen]; Marshal.Copy(sqlite3_column_blob(stmt, 9), enc, 0, encLen);
            string pfx = Encoding.ASCII.GetString(enc, 0, 3);
            if (pfx == "v20") { skippedV20++; continue; }
            if (pfx != "v10" || enc.Length < 31 || key == null) { failed++; continue; }
            byte[] nonce = new byte[12]; Buffer.BlockCopy(enc, 3, nonce, 0, 12);
            int ctLen = enc.Length - 31; byte[] ct = new byte[ctLen]; Buffer.BlockCopy(enc, 15, ct, 0, ctLen);
            byte[] tag = new byte[16]; Buffer.BlockCopy(enc, enc.Length - 16, tag, 0, 16);
            byte[] pt = DecryptGcm(key, nonce, ct, tag);
            if (pt == null) { failed++; continue; }
            int offset = 0;
            if (dbVer >= 24) { if (pt.Length < 32) { failed++; continue; } offset = 32; }
            val = Encoding.UTF8.GetString(pt, offset, pt.Length - offset);
          }
          if (string.IsNullOrEmpty(cpath) || !cpath.StartsWith("/")) cpath = "/";
          var d = new Dictionary<string, object>();
          d["name"] = name; d["value"] = val; d["path"] = cpath;
          d["secure"] = sec != 0; d["httpOnly"] = ho != 0;
          if (host.StartsWith(".")) d["domain"] = host; else d["url"] = (sec != 0 ? "https://" : "http://") + host + cpath;
          if (expUnix.HasValue) d["expires"] = expUnix.Value;
          if (ss == 1) d["sameSite"] = "Lax"; else if (ss == 2) d["sameSite"] = "Strict"; else if (ss == 0 && sec != 0) d["sameSite"] = "None";
          list.Add(d);
        }
      } finally { sqlite3_finalize(stmt); }
    } finally { sqlite3_close(db); }
    return list;
  }
}
'@
Add-Type -TypeDefinition $csharp -Language CSharp

function Read-AvatarDataUrl([string]$p) {
  if (-not (Test-Path $p)) { return $null }
  $fi = Get-Item $p
  if ($fi.Length -le 0 -or $fi.Length -gt 98304) { return $null }
  $bytes = [System.IO.File]::ReadAllBytes($p)
  if ($bytes.Length -lt 12) { return $null }
  $mime = $null
  if ($bytes[0] -eq 0x89 -and $bytes[1] -eq 0x50 -and $bytes[2] -eq 0x4e -and $bytes[3] -eq 0x47) { $mime = 'image/png' }
  elseif ($bytes[0] -eq 0xff -and $bytes[1] -eq 0xd8 -and $bytes[2] -eq 0xff) { $mime = 'image/jpeg' }
  if (-not $mime) { return $null }
  $url = "data:$mime;base64," + [Convert]::ToBase64String($bytes)
  if ($url.Length -le 140000) { return $url } else { return $null }
}

$Root = if ($env:CHROME_USER_DATA_DIR) { $env:CHROME_USER_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'Google\\Chrome\\User Data' }
$Key = $null; $InfoCache = @{}
$LocalStatePath = Join-Path $Root 'Local State'
if (Test-Path $LocalStatePath) {
  $ls = Get-Content -Raw -Path $LocalStatePath | ConvertFrom-Json
  if ($ls.os_crypt.encrypted_key) {
    $encKey = [Convert]::FromBase64String($ls.os_crypt.encrypted_key)
    $Key = [System.Security.Cryptography.ProtectedData]::Unprotect($encKey[5..($encKey.Length-1)], $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  }
  if ($ls.profile.info_cache) { $ls.profile.info_cache.PSObject.Properties | ForEach-Object { $InfoCache[$_.Name] = $_.Value } }
}

$TmpDir = Join-Path $env:TEMP ('asd-profiles-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TmpDir | Out-Null
try {
  $ProfilesOut = New-Object System.Collections.Generic.List[object]
  $TotalCookies = 0; $SkipV20 = 0; $Failed = 0
  if (Test-Path $Root) {
    Get-ChildItem -Path $Root -Directory | Where-Object { $_.Name -eq 'Default' -or $_.Name -match '^Profile \\d+$' } | ForEach-Object {
      $dirName = $_.Name
      $p1 = Join-Path $_.FullName 'Cookies'; $p2 = Join-Path $_.FullName 'Network\\Cookies'
      $db = if (Test-Path $p1) { $p1 } elseif (Test-Path $p2) { $p2 } else { $null }
      if (-not $db) { return }
      $info = $InfoCache[$dirName]
      $rawName = if ($info -and $info.name) { "$($info.name)".Trim() } else { '' }
      $gaiaName = if ($info -and $info.gaia_name) { "$($info.gaia_name)".Trim() } else { '' }
      $email = if ($info -and $info.user_name) { "$($info.user_name)".Trim() } else { '' }
      $display = if ($rawName -and $rawName -ne 'Person 1') { $rawName } elseif ($gaiaName) { $gaiaName } elseif ($rawName) { $rawName } else { $dirName }
      $pic = if ($info -and $info.gaia_picture_file_name) { [System.IO.Path]::GetFileName("$($info.gaia_picture_file_name)") } else { $null }
      $avatar = if ($pic) { Read-AvatarDataUrl (Join-Path $_.FullName $pic) } else { $null }
      if (-not $avatar) { $avatar = Read-AvatarDataUrl (Join-Path $_.FullName 'Google Profile Picture.png') }

      $dst = Join-Path $TmpDir "c_$($ProfilesOut.Count + 1).db"
      Copy-Item $db $dst -Force
      foreach ($s in '-wal','-shm') { if (Test-Path ($db + $s)) { Copy-Item ($db + $s) ($dst + $s) -Force } }
      $ver = [AsdWinChrome]::ReadDbVersion($dst)
      $sv = 0; $fl = 0
      $rows = [AsdWinChrome]::ReadRows($dst, $Key, $ver, [ref]$sv, [ref]$fl)
      $SkipV20 += $sv; $Failed += $fl; $TotalCookies += $rows.Count
      $entry = @{ name = $display; directoryName = $dirName; sourceHost = $env:COMPUTERNAME; cookies = $rows }
      if ($email) { $entry['accountEmail'] = $email }
      if ($avatar) { $entry['avatarDataUrl'] = $avatar }
      $ProfilesOut.Add($entry)
    }
  }
  if ($SkipV20 -gt 0) {
    Write-Host "提示：检测到 $SkipV20 条 Chrome 127+ App-Bound (v20) Cookie 无法用常规 DPAPI 解密已跳过；如需导入请改用弹窗「直接导入」。" -ForegroundColor Yellow
  }
  Write-Host "已扫描 $($ProfilesOut.Count) 个 Profile，准备上传 $TotalCookies 条 Cookie（跳过解密失败 $Failed 条）..."
  $Payload = @{ sourceHost = $env:COMPUTERNAME; profiles = $ProfilesOut } | ConvertTo-Json -Depth 7 -Compress
  $Handler = New-Object System.Net.Http.HttpClientHandler
  ${
    fpHex
      ? `$CaBytes = (New-Object System.Net.WebClient).DownloadData('${psCaUrl}')
  $Sha = [System.Security.Cryptography.SHA256]::Create()
  $ActualHex = ([BitConverter]::ToString($Sha.ComputeHash($CaBytes))).Replace('-', '').ToLowerInvariant()
  if ($ActualHex -ne '${fpHex}') { throw "CA SHA-256 指纹校验失败 / CA fingerprint mismatch" }
  $ExpectedCert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($CaBytes)
  $Handler.ServerCertificateCustomValidationCallback = { param($req, $cert, $chain, $errs)
    if ($errs -eq [System.Net.Security.SslPolicyErrors]::None) { return $true }
    $c2 = New-Object System.Security.Cryptography.X509Certificates.X509Chain
    $c2.ChainPolicy.ExtraStore.Add($ExpectedCert) | Out-Null
    $c2.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck
    $c2.ChainPolicy.VerificationFlags = [System.Security.Cryptography.X509Certificates.X509VerificationFlags]::AllowUnknownCertificateAuthority
    if (-not $c2.Build($cert)) { return $false }
    $rootThumb = $c2.ChainElements[$c2.ChainElements.Count - 1].Certificate.Thumbprint
    return $rootThumb -eq $ExpectedCert.Thumbprint
  }`
      : `# Using system-trusted TLS certificate`
  }
  $Client = New-Object System.Net.Http.HttpClient($Handler)
  $Client.DefaultRequestHeaders.Add('X-Profile-Push-Ticket', $Ticket)
  $Content = New-Object System.Net.Http.StringContent($Payload, [System.Text.Encoding]::UTF8, 'application/json')
  $Resp = $Client.PostAsync('${psUploadUrl}', $Content).Result
  $RespBody = $Resp.Content.ReadAsStringAsync().Result
  if (-not $Resp.IsSuccessStatusCode) { throw "Upload failed ($($Resp.StatusCode)): $RespBody" }
  Write-Host "完成 / Done: $RespBody" -ForegroundColor Green
} finally {
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $TmpDir
}
`;
}
