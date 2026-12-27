"""Bookings of the meeting rooms.

Times are minutes since midnight. Rooms can be booked from 8:00 to 20:00, in steps of 15 minutes, for at
most 4 hours. One meeting may start the minute another one ends.
"""
OPEN, CLOSE = 8 * 60, 20 * 60
STEP = 15
LONGEST = 4 * 60


class BookingError(Exception):
    pass


class Calendar:
    def __init__(self):
        self._bookings = {}
        self._last_id = 0

    def _check(self, room, day, start, end, ignore=None):
        if start % STEP or end % STEP:
            raise BookingError("use steps of 15 minutes")
        if end <= start:
            raise BookingError("the end must be after the start")
        if start < OPEN or end > CLOSE:
            raise BookingError("rooms are open from 8:00 to 20:00")
        if end - start > LONGEST:
            raise BookingError("4 hours at most")
        for id, (other_room, other_day, other_start, other_end, _) in self._bookings.items():
            if id != ignore and (other_room, other_day) == (room, day) and start < other_end and other_start < end:
                raise BookingError(f"taken by booking {id}")

    def book(self, room, day, start, end, who):
        self._check(room, day, start, end)
        self._last_id += 1
        self._bookings[self._last_id] = (room, day, start, end, who)
        return self._last_id

    def move(self, id, start, end):
        """Same room and day, other times. The booking stays as it was when the new time is not possible."""
        room, day, _, _, who = self._bookings[id]
        self._check(room, day, start, end, ignore=id)
        self._bookings[id] = (room, day, start, end, who)

    def cancel(self, id):
        """Cancelling twice is fine."""
        self._bookings.pop(id, None)

    def day(self, room, day):
        """(start, end, who) of the day's bookings, earliest first."""
        return sorted((start, end, who) for r, d, start, end, who in self._bookings.values() if (r, d) == (room, day))
