import { expect, test, setDefaultTimeout } from "bun:test";
import { privateLanIPv4 } from "../../src/assembly/mesh-lan.ts";
import { selectLanAddress } from "../../src/assembly/mesh-listen-addresses.ts";

setDefaultTimeout(2000);
const card = (address: string, internal = false) => [{ address, internal }];
const one = {
  wifi: card("192.168.1.3"),
  hidden: card("10.1.2.3", true),
  public: card("8.8.8.8"),
};
test("pairing chooses only an assigned external private IPv4", () => {
  expect(selectLanAddress(undefined, one)).toBe("192.168.1.3");
  for (const ip of ["10.1.2.3", "192.168.1.4", "8.8.8.8", ""]) {
    expect(() => selectLanAddress(ip, one)).toThrow("--address");
  }
  expect(() => selectLanAddress(undefined, {})).toThrow("--address");
});
test("several cards require an explicit choice and list both addresses", () => {
  const both = { ...one, wired: card("172.31.0.2") };
  expect(() => selectLanAddress(undefined, both)).toThrow(
    /--address.*192\.168\.1\.3.*172\.31\.0\.2/,
  );
  expect(selectLanAddress("172.31.0.2", both)).toBe("172.31.0.2");
});
test("pairing accepts only literal RFC1918 IPv4 endpoints", () => {
  for (const ip of ["10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.1"])
    expect(privateLanIPv4(ip)).toBe(true);
  for (const ip of [
    "localhost",
    "desk.local",
    "0.0.0.0",
    "::",
    "127.0.0.1",
    "169.254.1.1",
    "172.15.1.1",
    "172.32.1.1",
    "10.0.0.256",
    "10.1",
    "[10.0.0.1]",
    "::ffff:10.0.0.1",
    "100.64.0.1",
  ])
    expect(privateLanIPv4(ip)).toBe(false);
});
