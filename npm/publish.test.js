"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");
const { parseReleaseTag, platforms, readChecksums, preparePackages, packPackages } = require("./publish");
const { PLATFORMS, platformPackage } = require("./platform");
const { checkVersion, checkLineEndings } = require("./prepublish-check");
const { listFiles, checkTree } = require("./check-tarball-eol");
const { validateWorkflowContent, validateWorkflowDir } = require("../scripts/check-workflows");

function test(name, callback) {
  try {
    callback();
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

test("stable releases use the latest dist-tag", () => {
  assert.deepEqual(parseReleaseTag("v1.2.3"), { version: "1.2.3", distTag: "latest" });
});

test("prereleases use the next dist-tag", () => {
  assert.deepEqual(parseReleaseTag("v1.2.3-rc.1"), { version: "1.2.3-rc.1", distTag: "next" });
});

test("build metadata is accepted", () => {
  assert.deepEqual(parseReleaseTag("v1.2.3+build.4"), { version: "1.2.3+build.4", distTag: "latest" });
  assert.deepEqual(parseReleaseTag("v1.2.3+build-1"), { version: "1.2.3+build-1", distTag: "latest" });
});

test("invalid release tags are rejected", () => {
  for (const tag of ["", "1.2.3", "v1.2", "v01.2.3", "v1.2.3-", "v1.2.3+", "v1.2.3+a..b", "v1.2.3+a/b"]) {
    assert.throws(() => parseReleaseTag(tag));
  }
});

test("all release targets have npm platform packages", () => {
  assert.equal(platforms.length, 6);
  assert.deepEqual(
    platforms.map((platform) => platform.packageDir).sort(),
    [
      "cli-darwin-arm64",
      "cli-darwin-x64",
      "cli-linux-arm64",
      "cli-linux-x64",
      "cli-win32-arm64",
      "cli-win32-x64",
    ],
  );
});

test("launcher maps every supported Node platform and architecture", () => {
  assert.equal(platformPackage("darwin", "arm64"), "@etherscan/cli-darwin-arm64");
  assert.equal(platformPackage("darwin", "x64"), "@etherscan/cli-darwin-x64");
  assert.equal(platformPackage("linux", "arm64"), "@etherscan/cli-linux-arm64");
  assert.equal(platformPackage("linux", "x64"), "@etherscan/cli-linux-x64");
  assert.equal(platformPackage("win32", "arm64"), "@etherscan/cli-win32-arm64");
  assert.equal(platformPackage("win32", "x64"), "@etherscan/cli-win32-x64");
  assert.equal(platformPackage("freebsd", "x64"), null);
  assert.equal(Object.keys(PLATFORMS).length, 6);
});

// The mapping table above is pure, so it cannot prove the launcher acts on a nil
// lookup. Run the real launcher to cover the branch that the retired postinstall
// suite covered with ETHERSCAN_INSTALL_TEST_ARCH.
test("the launcher exits nonzero and names supported platforms on an unsupported one", () => {
  const launcher = path.join(__dirname, "bin", "etherscan.js");
  const script = [
    'const os = require("node:os");',
    'os.platform = () => "freebsd";',
    'os.arch = () => "x64";',
    `require(${JSON.stringify(launcher)});`,
  ].join("\n");
  const result = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not support freebsd x64/);
  assert.match(result.stderr, /Supported platforms: darwin arm64/);
});

test("launcher reinstall guidance names the umbrella package it ships in", () => {
  const packageInfo = require("../package.json");
  const source = fs.readFileSync(path.join(__dirname, "bin", "etherscan.js"), "utf8");
  // A hardcoded name here is how 1.0.3 shipped a message naming a package that
  // appeared nowhere in the source.
  assert.ok(
    !source.includes(`Reinstall ${packageInfo.name}`),
    "the reinstall hint must be derived from packageInfo.name, not hardcoded",
  );
  assert.match(source, /Reinstall \$\{packageInfo\.name\} without --omit=optional\./);
});

test("the development placeholder version cannot be published", () => {
  assert.throws(() => checkVersion("0.0.0-development"), /placeholder/);
});

test("release versions are accepted and malformed ones rejected", () => {
  checkVersion("1.0.2");
  checkVersion("1.0.2-rc.1");
  for (const version of ["", "1.0", "01.0.2", "v1.0.2"]) {
    assert.throws(() => checkVersion(version), /invalid release version/);
  }
});

function withFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "etherscan-prepublish-"));
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
  return dir;
}

test("LF shipped files are accepted", () => {
  const dir = withFixture({
    "scripts/install.sh": "#!/bin/sh\nset -eu\n",
    "npm/bin/etherscan.js": "\"use strict\";\n",
  });
  checkLineEndings(dir, ["scripts/install.sh", "npm/bin/etherscan.js"]);
});

test("a CRLF shipped file is rejected and named", () => {
  const dir = withFixture({
    "scripts/install.sh": "#!/bin/sh\r\nset -eu\r\n",
  });
  assert.throws(
    () => checkLineEndings(dir, ["scripts/install.sh"]),
    /^Error: scripts\/install\.sh contains CRLF line endings$/,
  );
});

test("a lone CR is rejected", () => {
  const dir = withFixture({ "README.md": "line\rnext\n" });
  assert.throws(() => checkLineEndings(dir, ["README.md"]), /CRLF line endings/);
});

// npm accepts globs and directories in "files". Silently skipping what this
// check cannot resolve would let a future "files" edit disable the gate while
// leaving the publish green, so each unresolvable shape must fail closed.
test("a missing entry fails closed", () => {
  const dir = withFixture({ "LICENSE": "MIT\n" });
  assert.throws(
    () => checkLineEndings(dir, ["LICENSE", "scripts/does-not-exist.sh"]),
    /scripts\/does-not-exist\.sh is listed in package\.json "files" but does not exist/,
  );
});

test("a directory entry fails closed", () => {
  const dir = withFixture({ "scripts/install.sh": "#!/bin/sh\r\n" });
  assert.throws(() => checkLineEndings(dir, ["scripts"]), /scripts is a directory/);
});

test("a glob entry fails closed", () => {
  const dir = withFixture({ "scripts/install.sh": "#!/bin/sh\r\n" });
  assert.throws(() => checkLineEndings(dir, ["scripts/*.sh"]), /is a glob pattern/);
});

test("binary entries are skipped", () => {
  const dir = withFixture({
    "vendor/etherscan.exe": Buffer.from([0x4d, 0x5a, 0x00, 0x0d, 0x0a, 0x00]),
  });
  checkLineEndings(dir, ["vendor/etherscan.exe"]);
});

// The tarball check walks the extracted tree, so it stays correct however
// package.json "files" is written.
test("the tree walk finds nested files and ignores how files[] is expressed", () => {
  const dir = withFixture({
    "scripts/install.sh": "#!/bin/sh\n",
    "npm/bin/etherscan.js": "\"use strict\";\n",
    "README.md": "# hi\n",
  });
  assert.deepEqual(listFiles(dir), ["README.md", "npm/bin/etherscan.js", "scripts/install.sh"]);
  checkTree(dir);
});

test("the tree walk catches a CRLF file nested anywhere", () => {
  const dir = withFixture({
    "README.md": "# hi\n",
    "scripts/nested/deep/install.sh": "#!/bin/sh\r\nset -eu\r\n",
  });
  assert.throws(
    () => checkTree(dir),
    /scripts\/nested\/deep\/install\.sh contains CRLF line endings/,
  );
});

test("the tree walk refuses an empty tree instead of passing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "etherscan-empty-"));
  assert.throws(() => checkTree(dir), /no files found/);
});

test("umbrella package ships only the launcher and documentation", () => {
  const packageInfo = require("../package.json");
  assert.equal(packageInfo.name, "@etherscan/cli");
  assert.equal(packageInfo.scripts.postinstall, undefined);
  for (const entry of ["npm/bin/etherscan.js", "npm/platform.js", "README.md", "LICENSE"]) {
    assert.ok(packageInfo.files.includes(entry), `${entry} must stay in package.json files`);
  }
  assert.equal(Object.keys(packageInfo.optionalDependencies).length, 6);
  for (const name of Object.values(PLATFORMS)) {
    assert.equal(packageInfo.optionalDependencies[name], packageInfo.version);
  }
  checkLineEndings(path.resolve(__dirname, ".."));
});

test("platform manifests enforce the intended os and cpu", () => {
  for (const [key, name] of Object.entries(PLATFORMS)) {
    const [expectedOS, expectedCPU] = key.split(" ");
    const directory = name.replace("@etherscan/", "");
    const manifest = require(path.join(__dirname, directory, "package.json"));
    assert.equal(manifest.name, name);
    assert.deepEqual(manifest.os, [expectedOS]);
    assert.deepEqual(manifest.cpu, [expectedCPU]);
    assert.equal(manifest.publishConfig.access, "public");
    assert.equal(manifest.version, require("../package.json").version);
    if (expectedOS === "win32") {
      assert.equal(manifest.bin, undefined);
    } else {
      assert.deepEqual(manifest.bin, { "etherscan-native": "etherscan" });
    }
  }
});

function writeTarGz(archivePath, entries) {
  const chunks = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content);
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, "utf8");
    header.write("0000755\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.write("        ", 148, 8, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) {
      sum += header[i];
    }
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(header);
    if (data.length > 0) {
      chunks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) {
        chunks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  fs.writeFileSync(archivePath, zlib.gzipSync(Buffer.concat(chunks)));
}

test("publisher verifies and stages all six release archives before the umbrella", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "etherscan-publish-fixture-"));
  const dist = path.join(root, "dist");
  const source = path.join(root, "source");
  const stage = path.join(root, "stage");
  fs.mkdirSync(dist);
  fs.mkdirSync(source);
  const checksums = [];

  const runArchive = (command, args) => {
    const result = spawnSync(command, args, { encoding: "utf8" });
    if (result.error || result.status !== 0) {
      throw result.error || new Error(`${command} failed: ${result.stderr}`);
    }
  };

  try {
    for (const platform of platforms) {
      const binary = path.join(source, platform.binary);
      fs.writeFileSync(binary, `${platform.packageDir}\n`);
      const archiveName = `etherscan_1.2.3_${platform.os}_${platform.arch}.${platform.extension}`;
      const archive = path.join(dist, archiveName);
      if (platform.extension === "zip") {
        if (process.platform === "win32") {
          runArchive("tar", ["-a", "-cf", archive, "-C", source, platform.binary]);
        } else {
          runArchive("zip", ["-jq", archive, binary]);
        }
      } else {
        runArchive("tar", ["-czf", archive, "-C", source, platform.binary]);
      }
      const hash = crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
      checksums.push(`${hash}  ${archiveName}`);
      fs.rmSync(binary);
    }
    fs.writeFileSync(path.join(dist, "checksums.txt"), `${checksums.join("\n")}\n`);

    const prepared = preparePackages("1.2.3", dist, stage);
    assert.equal(prepared.length, 7);
    assert.equal(prepared.at(-1).name, "@etherscan/cli");
    for (const pkg of prepared) {
      const manifest = JSON.parse(fs.readFileSync(path.join(pkg.directory, "package.json"), "utf8"));
      assert.equal(manifest.version, "1.2.3");
    }
    const umbrella = JSON.parse(
      fs.readFileSync(path.join(prepared.at(-1).directory, "package.json"), "utf8"),
    );
    for (const dependencyVersion of Object.values(umbrella.optionalDependencies)) {
      assert.equal(dependencyVersion, "1.2.3");
    }

    // This packs on the current host, including Windows where chmod cannot set
    // Unix mode bits. packPackages must reject a Unix package unless npm wrote
    // its native binary into the actual tarball as executable.
    const packed = packPackages(prepared, path.join(root, "packed"));
    assert.equal(packed.length, 7);
    for (const pkg of packed) {
      assert.ok(fs.existsSync(pkg.tarball), `${pkg.name} tarball must exist`);
    }

    const firstArchive = `etherscan_1.2.3_${platforms[0].os}_${platforms[0].arch}.${platforms[0].extension}`;
    fs.writeFileSync(
      path.join(dist, "checksums.txt"),
      `${"0".repeat(64)}  ${firstArchive}\n${checksums.slice(1).join("\n")}\n`,
    );
    assert.throws(
      () => preparePackages("1.2.3", dist, path.join(root, "invalid-stage")),
      /checksum verification failed/,
    );

    const checksumFile = path.join(dist, "checksums.txt");
    fs.writeFileSync(checksumFile, `${checksums.join("\n")}\n${"0".repeat(64)}  unexpected.tar.gz\n`);
    assert.throws(
      () => preparePackages("1.2.3", dist, path.join(root, "extra-checksum")),
      /unexpected checksum entry/,
    );

    fs.writeFileSync(checksumFile, `${checksums[0]}\n${checksums.join("\n")}\n`);
    assert.throws(() => readChecksums(checksumFile), /duplicate checksum entry/);

    fs.writeFileSync(checksumFile, "not-a-valid-checksum-line\n");
    assert.throws(() => readChecksums(checksumFile), /malformed checksum line/);

    fs.writeFileSync(checksumFile, `${checksums.join("\n")}\n`);
    const extraFile = path.join(dist, "unexpected.txt");
    fs.writeFileSync(extraFile, "unexpected");
    assert.throws(
      () => preparePackages("1.2.3", dist, path.join(root, "extra-file")),
      /unexpected entry in release directory/,
    );
    fs.rmSync(extraFile);

    const traversalArchive = path.join(dist, firstArchive);
    writeTarGz(traversalArchive, [
      { name: "etherscan", content: "ok" },
      { name: "../escape", content: "bad" },
    ]);
    const traversalHash = crypto.createHash("sha256").update(fs.readFileSync(traversalArchive)).digest("hex");
    fs.writeFileSync(checksumFile, `${traversalHash}  ${firstArchive}\n${checksums.slice(1).join("\n")}\n`);
    assert.throws(
      () => preparePackages("1.2.3", dist, path.join(root, "traversal-stage")),
      /unsafe path traversal/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("workflow security check passes on repository workflows and rejects unsafe patterns", () => {
  const { files, errors } = validateWorkflowDir(path.resolve(__dirname, "..", ".github", "workflows"));
  assert.ok(files.length >= 3);
  assert.deepEqual(errors, []);

  const sha = "d23441a48e516b6c34aea4fa41551a30e30af803";
  const cases = [
    {
      name: "mutable tag",
      yaml: "permissions: {}\njobs:\n  t:\n    steps:\n      - uses: actions/checkout@v6\n        with:\n          persist-credentials: false\n",
      match: /40-char commit SHA/,
    },
    {
      name: "short sha",
      yaml: "permissions: {}\njobs:\n  t:\n    steps:\n      - uses: actions/checkout@d23441a # v6.1.0\n        with:\n          persist-credentials: false\n",
      match: /40-char commit SHA/,
    },
    {
      name: "missing top-level permissions",
      yaml: `jobs:\n  t:\n    steps:\n      - uses: actions/checkout@${sha} # v6.1.0\n        with:\n          persist-credentials: false\n`,
      match: /missing top-level permissions/,
    },
    {
      name: "top-level write permission",
      yaml: `permissions:\n  contents: write\njobs:\n  t:\n    steps:\n      - uses: actions/checkout@${sha} # v6.1.0\n        with:\n          persist-credentials: false\n`,
      match: /must not grant write access/,
    },
    {
      name: "pull_request_target",
      yaml: `on:\n  pull_request_target:\npermissions: {}\njobs:\n  t:\n    steps:\n      - uses: actions/checkout@${sha} # v6.1.0\n        with:\n          persist-credentials: false\n`,
      match: /pull_request_target/,
    },
    {
      name: "missing persist-credentials",
      yaml: `permissions: {}\njobs:\n  t:\n    steps:\n      - uses: actions/checkout@${sha} # v6.1.0\n`,
      match: /persist-credentials: false/,
    },
    {
      name: "unpinned go install",
      yaml: `permissions: {}\njobs:\n  t:\n    steps:\n      - run: go install golang.org/x/vuln/cmd/govulncheck@latest\n`,
      match: /go install .*@latest/,
    },
    {
      name: "job-level write-all",
      yaml: `permissions: {}\njobs:\n  t:\n    permissions: write-all\n    steps:\n      - run: echo ok\n`,
      match: /must not grant write-all/,
    },
    {
      name: "checkout after run block with dash line",
      yaml: `permissions: {}\njobs:\n  t:\n    steps:\n      - run: |\n          echo hi\n          - not-a-step\n      - uses: actions/checkout@${sha} # v6.1.0\n`,
      match: /persist-credentials: false/,
    },
  ];
  for (const tc of cases) {
    const errs = validateWorkflowContent("test.yml", tc.yaml);
    assert.ok(errs.some((e) => tc.match.test(e)), `${tc.name}: got ${JSON.stringify(errs)}`);
  }

  const validWithDashInRun = `permissions: {}\njobs:\n  t:\n    steps:\n      - uses: actions/checkout@${sha} # v6.1.0\n        with:\n          persist-credentials: false\n      - run: |\n          echo ok\n          - uses: actions/checkout@v6\n`;
  assert.deepEqual(validateWorkflowContent("valid.yml", validWithDashInRun), []);

  const releaseYaml = fs.readFileSync(path.resolve(__dirname, "..", ".github", "workflows", "release.yml"), "utf8");
  const setupGoBlocks = releaseYaml.match(/uses:\s*actions\/setup-go@[\s\S]*?(?=\r?\n\s*- name:|\r?\n  [a-z]+:|$)/g) || [];
  assert.equal(setupGoBlocks.length, 2, "release.yml must have two setup-go steps");
  for (const block of setupGoBlocks) {
    assert.match(block, /cache:\s*false/, "every setup-go step in release.yml must disable caching");
  }
});
