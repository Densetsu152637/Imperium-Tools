package store

type Saver interface {
	Save(key string) bool
	Close()
}

type Disk struct{}

func (d *Disk) Save(key string) bool { return Check(key) }
func (d *Disk) Close()               {}

type Half struct{}

func (Half) Save(key string) bool { return true }

func Check(key string) bool { return key != "" }
