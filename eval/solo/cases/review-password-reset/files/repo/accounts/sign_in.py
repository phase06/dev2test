"""Signing in with a password."""


def sign_in(users, email, password):
    """The user, or None when the address or the password is wrong."""
    try:
        user = users.find(email)
    except KeyError:
        return None
    return user if users.check_password(user, password) else None
