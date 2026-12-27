import unittest

from accounts.sign_in import sign_in
from accounts.users import Users


class SignInTest(unittest.TestCase):
    def test_sign_in(self):
        users = Users()
        users.add("Ina@example.com", "secret")
        self.assertEqual(sign_in(users, "ina@example.com", "secret")["email"], "ina@example.com")
        self.assertIsNone(sign_in(users, "ina@example.com", "wrong"))
        self.assertIsNone(sign_in(users, "nobody@example.com", "secret"))


if __name__ == "__main__":
    unittest.main()
