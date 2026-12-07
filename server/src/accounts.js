const bcrypt = require("bcryptjs");
const { db, validPassword } = require("./db");

const addUser = db.prepare(`
  INSERT INTO users (username, password_hash, role)
  SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE username = ? COLLATE NOCASE)
`);

function addPasswordUser(username, password, role = "user") {
  if (typeof username !== "string" || !/^[a-zA-Z0-9_.]{3,32}$/.test(username) || !validPassword(password)) {
    return { error: "Tên đăng nhập từ 3–32 ký tự, dùng chữ, số, dấu chấm hoặc gạch dưới. Mật khẩu từ 12 ký tự, tối đa 72 byte.", status: 400 };
  }
  const result = addUser.run(username, bcrypt.hashSync(password, 10), role, username);
  if (!result.changes) return { error: "Tên đăng nhập đã được sử dụng.", status: 409 };
  return { id: Number(result.lastInsertRowid), username, role };
}

module.exports = { addPasswordUser };
