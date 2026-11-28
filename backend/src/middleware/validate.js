// Validates req.query / req.params / req.body against zod schemas.
// On success the parsed (and type-converted) values are put on `req.valid`.
// On failure zod's error is thrown and the error handler turns it into a 400.

export function validate(schemas) {
  return (req, _res, next) => {
    req.valid = {};
    for (const part of ['params', 'query', 'body']) {
      if (schemas[part]) req.valid[part] = schemas[part].parse(req[part] ?? {});
    }
    next();
  };
}
