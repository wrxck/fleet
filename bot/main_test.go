package main

import "testing"

func TestNoCommandRunsAnArbitraryShell(t *testing.T) {
	reg := newRegistry()
	for _, name := range []string{"sh", "shell"} {
		if reg.Lookup(name) != nil {
			t.Errorf("a chat message can start /%s", name)
		}
	}
}

func TestOperatorCommandsStayRegistered(t *testing.T) {
	reg := newRegistry()
	for _, name := range []string{"status", "restart", "logs", "health", "approve", "reject", "guard", "help"} {
		if reg.Lookup(name) == nil {
			t.Errorf("/%s is not registered", name)
		}
	}
}
