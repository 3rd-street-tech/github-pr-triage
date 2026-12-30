// Vitest configuration. The environment is node: the suites exercise
// the userscript's pure functions on captured HTML strings.
module.exports = {
  test: {
    environment: 'node',
    include: ['test/**/*.test.js'],
    // describe/it/expect/beforeEach are used as globals in the test
    // files (vitest cannot be require()d from CommonJS modules).
    globals: true
  }
};
