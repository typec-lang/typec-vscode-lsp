// langium-cli 4.1 ships its schema without an ID. On Node 26, jsonschema
// cannot resolve local references against its fallback URL. Supply the actual
// schema URL in memory so the CLI still validates the config and handles flags.
const cli = import.meta.resolve('langium-cli');
const { schema } = await import(new URL('./generator/node-util.js', cli));
const config = await schema;
config.$id ??= new URL('../langium-config-schema.json', cli).href;

process.argv.splice(2, 0, 'generate');
await import(new URL('./langium.js', cli));
