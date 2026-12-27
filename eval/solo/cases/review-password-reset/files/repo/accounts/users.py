"""The people who can sign in."""
import hashlib
import os


class Users:
    def __init__(self):
        self._by_email = {}

    def add(self, email, password):
        user = {"email": email.lower(), "salt": os.urandom(16)}
        self.set_password(user, password)
        self._by_email[user["email"]] = user
        return user

    def find(self, email):
        """The user with this address. Raises KeyError when there is none."""
        return self._by_email[email.lower()]

    def set_password(self, user, password):
        user["password"] = self._hash(password, user["salt"])

    def check_password(self, user, password):
        return user["password"] == self._hash(password, user["salt"])

    @staticmethod
    def _hash(password, salt):
        return hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)
