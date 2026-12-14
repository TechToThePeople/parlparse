module.exports = () => ({
  defaultConnection: "live",
  _defaultConnection: "live",
  connections: {
    mepwatch: {
      connector: "bookshelf",
      settings: {
        client: "sqlite3",
        connection: {
          filename: "data//term10.db",
        },
      },
      options: {
        useNullAsDefault: true,
      },
    },
  },
});
