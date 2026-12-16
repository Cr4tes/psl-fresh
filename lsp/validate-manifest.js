const Ajv2020 = require("ajv/dist/2020");
const fs = require("fs");

const schema = JSON.parse(fs.readFileSync("/tmp/fresh-package.schema.json", "utf8"));
const manifest = JSON.parse(
  fs.readFileSync(
    "/var/home/rcraita/.openclaw/workspace/projects/psl-fresh/package.json",
    "utf8"
  )
);

const ajv = new Ajv2020({ strict: false, allErrors: true });
const validate = ajv.compile(schema);

if (validate(manifest)) {
  console.log("VALID: manifest conforms to the Fresh package schema");
} else {
  console.log("INVALID:");
  for (const e of validate.errors) {
    console.log(` - ${e.instancePath || "(root)"} ${e.message}`);
  }
  process.exitCode = 1;
}
