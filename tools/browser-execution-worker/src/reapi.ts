// Read the REAPI Action, Command, Directory and Digest messages stored in CAS.
// JSON on the worker control API uses the protobuf field names in lower camel case.
export interface Digest { hash: string; sizeBytes: string }

type Field = { tag: number; value: bigint | Uint8Array };

function* fields(bytes: Uint8Array): Generator<Field> {
  let offset = 0;

  function varint(): bigint {
    let result = 0n;
    for (let shift = 0n; shift < 64n && offset < bytes.length; shift += 7n) {
      const byte = bytes[offset++];
      if (shift === 63n && byte > 1) throw new Error("Invalid protobuf varint");
      result |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return result;
    }
    throw new Error("Invalid protobuf varint");
  }

  function take(size: number): Uint8Array {
    if (!Number.isSafeInteger(size) || size > bytes.length - offset) {
      throw new Error("Truncated protobuf field");
    }
    const value = bytes.subarray(offset, offset + size);
    offset += size;
    return value;
  }

  while (offset < bytes.length) {
    const key = Number(varint());
    const tag = key >>> 3;
    if (!tag || key > 0xffffffff) throw new Error("Invalid protobuf tag");
    switch (key & 7) {
      case 0: yield { tag, value: varint() }; break;
      case 1: take(8); break;
      case 2: yield { tag, value: take(Number(varint())) }; break;
      case 5: take(4); break;
      default: throw new Error("Unsupported protobuf wire type");
    }
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function message(field: Field): Uint8Array {
  if (!(field.value instanceof Uint8Array)) throw new Error("Expected a protobuf message");
  return field.value;
}

function string(field: Field): string {
  return decoder.decode(message(field));
}

export function digestSize(digest: Digest): number {
  const size = Number(digest.sizeBytes ?? "0");
  if (!/^[a-f0-9]{64}$/.test(digest.hash) || !Number.isSafeInteger(size) || size < 0) {
    throw new Error("Invalid CAS digest");
  }
  return size;
}

function decodeDigest(bytes: Uint8Array): Digest {
  const digest = { hash: "", sizeBytes: "0" };
  for (const field of fields(bytes)) {
    if (field.tag === 1) digest.hash = string(field);
    if (field.tag === 2 && typeof field.value === "bigint") digest.sizeBytes = String(field.value);
  }
  digestSize(digest);
  return digest;
}

export function decodeAction(bytes: Uint8Array) {
  let command: Digest | undefined;
  let inputs: Digest | undefined;
  for (const field of fields(bytes)) {
    if (field.tag === 1) command = decodeDigest(message(field));
    if (field.tag === 2) inputs = decodeDigest(message(field));
  }
  if (!command || !inputs) throw new Error("Action is missing its command or input root digest");
  return { command, inputs };
}

function decodeStringPair(bytes: Uint8Array): [string, string] {
  let key = "", value = "";
  for (const field of fields(bytes)) {
    if (field.tag === 1) key = string(field);
    if (field.tag === 2) value = string(field);
  }
  return [key, value];
}

export function decodeCommand(bytes: Uint8Array) {
  const argv: string[] = [];
  const environment: Record<string, string> = Object.create(null);
  const outputs: string[] = [];
  const legacyOutputs: string[] = [];
  let cwd = "";
  for (const field of fields(bytes)) {
    switch (field.tag) {
      case 1: argv.push(string(field)); break;
      case 2: {
        const [name, value] = decodeStringPair(message(field));
        environment[name] = value;
        break;
      }
      case 3:
      case 4: legacyOutputs.push(string(field)); break;
      case 6: cwd = string(field); break;
      case 7: outputs.push(string(field)); break;
    }
  }
  return { argv, environment, cwd, outputs: outputs.length ? outputs : legacyOutputs };
}

function decodeNode(bytes: Uint8Array) {
  let name = "", executable = false;
  let digest: Digest | undefined;
  for (const field of fields(bytes)) {
    if (field.tag === 1) name = string(field);
    if (field.tag === 2) digest = decodeDigest(message(field));
    if (field.tag === 4) executable = field.value === 1n;
  }
  if (!digest) throw new Error("Input node is missing its CAS digest");
  return { name, digest, executable };
}

export function decodeDirectory(bytes: Uint8Array) {
  const directories: ReturnType<typeof decodeNode>[] = [];
  const files: ReturnType<typeof decodeNode>[] = [];
  const symlinks: { name: string; target: string }[] = [];
  for (const field of fields(bytes)) {
    if (field.tag === 1) files.push(decodeNode(message(field)));
    if (field.tag === 2) directories.push(decodeNode(message(field)));
    if (field.tag === 3) {
      const [name, target] = decodeStringPair(message(field));
      symlinks.push({ name, target });
    }
  }
  return { directories, files, symlinks };
}
