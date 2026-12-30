const unsafe =
  /[\p{Zl}\p{Zp}\p{Noncharacter_Code_Point}\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}:/\\]/u;
const sensitive =
  /^(?:\.|(?:_netrc|fish_history)$|id_(?:rsa|dsa|ecdsa|ed25519))|\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfvars(?:\.json)?|tfstate(?:\.backup)?)$|(?:^|[^\p{L}\p{N}])(?:credentials?|secrets?|passwords?|tokens?)(?:$|[^\p{L}\p{N}])/iu;
export function plainChildName(name: unknown): name is string {
  return pathComponent(name) && !sensitive.test(name);
}
export function pathComponent(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 255 &&
    encoder.encode(name).length <= 255 &&
    name.normalize("NFC") === name &&
    !unsafe.test(name) &&
    !/[. ]$/.test(name)
  );
}
const encoder = new TextEncoder();
