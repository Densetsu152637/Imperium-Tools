package app

import (
	st "example.test/fx/store"
)

func Run() bool {
	d := &st.Disk{}
	defer d.Close()
	return d.Save("a") && st.Check("b")
}
