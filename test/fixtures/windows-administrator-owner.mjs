import koffi from "koffi";

const advapi = koffi.load("advapi32.dll");
const kernel = koffi.load("kernel32.dll");
const tokenOwner = koffi.struct("TEST_TOKEN_OWNER", { owner: "void *" });
const current = kernel.func("void * __stdcall GetCurrentProcess()");
const close = kernel.func("bool __stdcall CloseHandle(void *handle)");
const free = kernel.func("void * __stdcall LocalFree(void *memory)");
const lastError = kernel.func("uint32_t __stdcall GetLastError()");
const openToken = advapi.func(
  "bool __stdcall OpenProcessToken(void *process, uint32_t access, _Out_ void **token)",
);
const parseSid = advapi.func(
  "bool __stdcall ConvertStringSidToSidW(str16 text, _Out_ void **sid)",
);
const setToken = advapi.func(
  "bool __stdcall SetTokenInformation(void *token, int kind, TEST_TOKEN_OWNER *owner, uint32_t bytes)",
);
const token = [null];
const sid = [null];
const TOKEN_ADJUST_DEFAULT = 0x80;
const TOKEN_OWNER = 4;

function check(result, action) {
  if (!result) throw new Error(`${action} failed (${lastError()})`);
}

check(openToken(current(), TOKEN_ADJUST_DEFAULT, token), "OpenProcessToken");
try {
  check(parseSid("S-1-5-32-544", sid), "ConvertStringSidToSidW");
  check(
    setToken(
      token[0],
      TOKEN_OWNER,
      { owner: sid[0] },
      koffi.sizeof(tokenOwner),
    ),
    "SetTokenInformation(TokenOwner, Administrators)",
  );
} finally {
  if (sid[0] !== null) free(sid[0]);
  close(token[0]);
}
