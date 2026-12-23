from .. import base
from ..base import (
    Disk,
    Saver,
)
from typing import Generic, TypeVar

T = TypeVar("T")


class Memory(Saver, Generic[T]):
    def save(self, key):
        return True


def run():
    return Disk().save("a") and base.check("b")
