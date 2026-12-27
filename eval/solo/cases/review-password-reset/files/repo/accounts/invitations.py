"""Inviting somebody to a team."""


def invite(users, mailer, team, email):
    """Members are added at once, everybody else gets an email to sign up first."""
    try:
        user = users.find(email)
    except KeyError:
        mailer.send(email, f"You are invited to {team['name']}. Sign up to join.")
        team["waiting"].append(email.lower())
        return
    team["members"].append(user["email"])
