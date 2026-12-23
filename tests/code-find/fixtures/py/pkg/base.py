LIMIT = 10


class Saver:
    def save(self, key):
        raise NotImplementedError


class Disk(Saver):
    def save(self, key):
        return check(key)


def check(key):
    return bool(key)
