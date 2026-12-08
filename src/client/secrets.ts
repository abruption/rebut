import type { Provider } from "../contracts.js";
import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { homedir } from "node:os";
import { dirname, delimiter, join } from "node:path";
import { providerEnvName, type Settings } from "./settings.js";
const KEYCHAIN = String.raw`ObjC.import('Foundation');ObjC.import('Security');
ObjC.bindFunction('SecItemCopyMatching',['int',['id','id*']]);ObjC.bindFunction('SecKeychainOpen',['int',['char*','id*']]);ObjC.bindFunction('SecKeychainGetStatus',['int',['id','unsigned int*']]);
const input=JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile,$.NSUTF8StringEncoding)));
if(input.service!=='com.abruption.rebut'||!['codex-mcp-bearer','codex-mcp-admin','openai-api-key','anthropic-api-key','gemini-api-key'].includes(input.account))throw Error('Invalid identity');
const ref=Ref();let stage='open',status=$.SecKeychainOpen(ObjC.unwrap($.NSHomeDirectory())+'/Library/Keychains/login.keychain-db',ref),value=null;
function attrs(){const q=$.NSMutableDictionary.alloc.init;q.setObjectForKey($('genp'),$('class'));q.setObjectForKey($(input.service),$('svce'));q.setObjectForKey($(input.account),$('acct'));return q;}
if(status===0){stage='status';const flags=Ref();status=$.SecKeychainGetStatus(ref[0],flags);}
if(status===0){const q=attrs();q.setObjectForKey($.NSArray.arrayWithObject(ref[0]),$('m_SearchList'));
if(input.action==='store'){const data=$(input.value).dataUsingEncoding($.NSUTF8StringEncoding);const changes=$.NSMutableDictionary.alloc.init;changes.setObjectForKey(data,$('v_Data'));stage='update';status=$.SecItemUpdate(q,changes);if(status===-25300){const add=attrs();add.setObjectForKey(data,$('v_Data'));add.setObjectForKey(ref[0],$('u_Keychain'));stage='add';status=$.SecItemAdd(add,null);}}
else if(input.action==='load'){q.setObjectForKey($(true),$('r_Data'));q.setObjectForKey($('m_LimitOne'),$('m_Limit'));const result=Ref();stage='load';status=$.SecItemCopyMatching(q,result);if(status===0)value=ObjC.unwrap($.NSString.alloc.initWithDataEncoding(result[0],$.NSUTF8StringEncoding));}else{status=-50;stage='action';}}
$.NSFileHandle.fileHandleWithStandardOutput.writeData($(JSON.stringify({status,stage,value})).dataUsingEncoding($.NSUTF8StringEncoding));`;
export function validateToken(token: string): string {
  if (!/^[\x21-\x7e]{32,512}$/.test(token)) throw new Error("TOKEN_INVALID");
  return token;
}
const HELPER_OUTPUT_LIMIT = 8192;

async function credentialOutput(
  executable: string,
  args: string[],
  input: string,
  timeoutMs: number,
  unavailable: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  if (signal?.aborted) throw new Error(unavailable);
  // On POSIX, helpers may themselves be wrappers around another executable.
  // Isolate that process group so abort also closes inherited pipes.
  const processGroup = process.platform !== "win32";
  let child;
  try {
    child = spawn(executable, args, {
      env,
      detached: processGroup,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    throw new Error(unavailable);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let failed = false;
    const stop = () => {
      if (failed) return;
      failed = true;
      if (processGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group may have already exited.
          child.kill("SIGKILL");
        }
      } else {
        child.kill("SIGKILL");
      }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = setTimeout(stop, timeoutMs);
    const listening = signal && addAbortListener(signal, stop);
    child.on("error", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stderr.on("error", stop);
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > HELPER_OUTPUT_LIMIT) stop();
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > HELPER_OUTPUT_LIMIT) stop();
    });
    child.once("close", (status) => {
      clearTimeout(timer);
      listening?.[Symbol.dispose]();
      if (failed || status !== 0) reject(new Error(unavailable));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    child.stdin.end(input);
  });
}

async function keychain(
  action: "load" | "store",
  value?: string,
  role: "review" | "admin" | "provider" = "review",
  provider: Provider = "openai",
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (process.platform !== "darwin") throw new Error("KEYCHAIN_UNSUPPORTED");
  const stdout = await credentialOutput(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", KEYCHAIN],
    JSON.stringify({
      action,
      service: "com.abruption.rebut",
      account:
        role === "provider"
          ? `${provider}-api-key`
          : role === "admin"
            ? "codex-mcp-admin"
            : "codex-mcp-bearer",
      ...(value ? { value } : {}),
    }),
    20000,
    "KEYCHAIN_UNAVAILABLE",
    signal,
  );
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("KEYCHAIN_UNAVAILABLE");
  }
  if (parsed?.status !== 0) throw new Error("KEYCHAIN_UNAVAILABLE");
  return action === "load" ? validateToken(typeof parsed.value === "string" ? parsed.value : "") : undefined;
}
export async function storeToken(
  token: string,
  settings: Settings,
  role: "review" | "admin" | "provider" = "review",
  provider: Provider = settings.provider ?? "openai",
  signal?: AbortSignal,
): Promise<void> {
  validateToken(token);
  if (settings.secretStore !== "keychain")
    throw new Error("TOKEN_STORAGE_REQUIRES_KEYCHAIN");
  await keychain("store", token, role, provider, signal);
  if ((await keychain("load", undefined, role, provider, signal)) !== token)
    throw new Error("KEYCHAIN_READBACK_FAILED");
}
export async function loadToken(
  settings: Settings,
  role: "review" | "admin" | "provider" = "review",
  provider: Provider = settings.provider ?? "openai",
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new Error("CREDENTIAL_LOOKUP_ABORTED");
  if (settings.secretStore === "env")
    return validateToken(
      (role === "provider"
        ? process.env[providerEnvName(settings, provider)]
        : role === "admin"
          ? process.env.REBUT_ADMIN_TOKEN
          : process.env.REBUT_TOKEN) || "",
    );
  if (settings.secretStore === "keychain")
    return (await keychain("load", undefined, role, provider, signal))!;
  const executable = process.env.REBUT_BW_GET || "bw-get";
  const providerItem = {
    openai: settings.vaultwardenApiKeyItem ?? "Rebut — OpenAI API Key",
    anthropic: settings.vaultwardenAnthropicApiKeyItem ?? "Rebut — Anthropic API Key",
    gemini: settings.vaultwardenGeminiApiKeyItem ?? "Rebut — Gemini API Key",
  };
  const stdout = await credentialOutput(
    executable,
    [
      role === "provider"
        ? providerItem[provider]
        : role === "admin"
          ? settings.vaultwardenAdminItem
          : settings.vaultwardenItem,
    ],
    "",
    30000,
    "VAULTWARDEN_UNAVAILABLE",
    signal,
    {
      ...process.env,
      PATH: [
        dirname(process.execPath),
        join(homedir(), ".local", "bin"),
        process.env.PATH || "",
      ].join(delimiter),
    },
  );
  return validateToken(stdout.trim());
}
