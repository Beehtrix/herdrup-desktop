package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

func TestSavedTerminalSurvivesReopenWithoutCrossingScope(t *testing.T) {
	d, fixture, starts := creationDesk(t, false)
	result, err := d.CreateTerminal(context.Background(), "create")
	if err != nil || result.Phase != "started" || result.Terminal == nil {
		t.Fatalf("create: %+v %v", result, err)
	}
	board := d.Board()
	target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: result.Terminal.PaneID}
	if err := d.RenameTerminal(context.Background(), target, "Build logs"); err != nil {
		t.Fatal(err)
	}
	if labels := creationState(t, fixture)["labels"].(map[string]string); labels[target.PaneID] != "Build logs" {
		t.Fatalf("pane name did not reach daemon: %+v", labels)
	}
	reopened := newDesk(d.dir)
	saved, err := reopened.terminals.list(terminalScope(target.MachineID, target.Session))
	if err != nil || len(saved) != 1 || saved[0].Label != "Build logs" || saved[0].PaneID != target.PaneID {
		t.Fatalf("reopened: %+v %v", saved, err)
	}
	for _, scope := range []string{terminalScope("another-host", target.Session), terminalScope(target.MachineID, "another-session")} {
		rows, err := reopened.terminals.list(scope)
		if err != nil || len(rows) != 0 {
			t.Fatalf("cross-scope saved terminal: %+v %v", rows, err)
		}
	}
	if starts.Load() != 0 {
		t.Fatal("plain terminal started an agent")
	}
	view, err := d.OpenTerminalView(target, "shell")
	if err != nil {
		t.Fatal(err)
	}
	// #531: the page reads topicSessions' length; null kept the saved terminal from opening.
	if raw, _ := json.Marshal(view); !strings.Contains(string(raw), `"topicSessions":[]`) {
		t.Fatalf("a saved terminal's view must carry an empty topic list: %s", raw)
	}
	forged := target
	forged.PaneID = "not-saved"
	if _, err := d.OpenTerminalView(forged, "forged"); err == nil {
		t.Fatal("opened unsaved pane")
	}
	if err := d.ForgetTerminal(target); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ChatPrompt(context.Background(), "shell", "must not reach forgotten pane"); err == nil {
		t.Fatal("forgotten terminal retained write authority")
	}
	if state := creationState(t, fixture); len(state["panes"].([]string)) != 1 || strings.Contains(state["calls"].(string), "pane.close") {
		t.Fatalf("forget closed remote shell: %+v", state)
	}
}

func TestTerminalPersistenceFailureClosesOnlyNewPane(t *testing.T) {
	d, fixture, _ := creationDesk(t, false)
	scope := terminalScope(d.Board().MachineID, d.Board().Session)
	if _, err := d.terminals.list(scope); err != nil {
		t.Fatal(err)
	}
	original := d.terminals.path
	blocker := filepath.Join(t.TempDir(), "not-a-directory")
	if err := os.WriteFile(blocker, []byte("block"), 0600); err != nil {
		t.Fatal(err)
	}
	d.terminals.path = filepath.Join(blocker, "terminals.json")
	failed, err := d.CreateTerminal(context.Background(), "create")
	if err != nil || failed.Phase != "failed" {
		t.Fatalf("save failure: %+v %v", failed, err)
	}
	if state := creationState(t, fixture); len(state["panes"].([]string)) != 0 {
		t.Fatalf("failed save leaked pane: %+v", state)
	}
	d.terminals.path = original
	result, err := d.CreateTerminal(context.Background(), "create")
	if err != nil || result.Phase != "started" || result.Terminal == nil {
		t.Fatalf("retry: %+v %v", result, err)
	}
	saved, err := d.terminals.list(scope)
	if err != nil || len(saved) != 1 || saved[0].PaneID != result.Terminal.PaneID {
		t.Fatalf("failed save polluted records: %+v %v", saved, err)
	}
}

func TestPlainTerminalWritesWithoutSubmittingAndRetainsUncertainClose(t *testing.T) {
	fixture := fakeherdr.NewCreation(nil)
	writes := make(chan string, 4)
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "pane.send_text" {
				var p struct {
					Text string `json:"text"`
				}
				if err := json.Unmarshal(raw, &p); err != nil {
					panic(err)
				}
				writes <- p.Text
				return map[string]any{"type": "ok"}, nil
			}
			if method == "pane.close" {
				return map[string]any{"type": "pane_info"}, nil
			}
			if method == "pane.rename" {
				return nil, &fakeherdr.APIError{Code: "permission_denied", Message: "rename refused"}
			}
			if value, err, handled := fixture.Handle(method, raw); handled {
				return value, err
			}
			return previous(method, raw)
		}
	})
	board := d.Board()
	if err := d.OpenCreation(board.MachineID, board.Session, "terminal"); err != nil {
		t.Fatal(err)
	}
	result, err := d.CreateTerminal(context.Background(), "terminal")
	if err != nil || result.Terminal == nil {
		t.Fatalf("create: %+v %v", result, err)
	}
	target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: result.Terminal.PaneID}
	if _, err := d.OpenTerminalView(target, "shell"); err != nil {
		t.Fatal(err)
	}
	if err := d.RenameTerminal(context.Background(), target, "Not saved"); err == nil {
		t.Fatal("rename refusal was hidden")
	}
	unchanged, err := d.SavedTerminals(target.MachineID, target.Session)
	if err != nil || len(unchanged) != 1 || unchanged[0].Label != result.Terminal.Label {
		t.Fatalf("refused rename changed saved name: %+v %v", unchanged, err)
	}
	receipt, err := d.ChatPrompt(context.Background(), "shell", "printf hello")
	if err != nil || !strings.Contains(receipt, `"delivery":"written"`) {
		t.Fatalf("write: %s %v", receipt, err)
	}
	select {
	case text := <-writes:
		if text != "printf hello" {
			t.Fatalf("shell input was submitted or altered: %q", text)
		}
	default:
		t.Fatal("terminal received no text")
	}
	if err := d.CloseTerminal(context.Background(), target); err == nil {
		t.Fatal("unexpected close reply accepted")
	}
	saved, err := d.SavedTerminals(target.MachineID, target.Session)
	if err != nil || len(saved) != 1 || saved[0].PaneID != target.PaneID {
		t.Fatalf("uncertain close lost handle: %+v %v", saved, err)
	}
}

func TestTerminalCreationRejectsClosedScope(t *testing.T) {
	d, fixture, _ := creationDesk(t, false)
	d.CloseCreation("create")
	if _, err := d.CreateTerminal(context.Background(), "create"); err == nil {
		t.Fatal("closed scope created terminal")
	}
	if state := creationState(t, fixture); strings.Contains(state["calls"].(string), "pane.split") {
		t.Fatalf("closed scope reached daemon: %+v", state)
	}
}

func TestToolTerminalsCoexistWithPrimaryView(t *testing.T) {
	d, _, _ := creationDesk(t, false)
	board := d.Board()
	// Create two real shell panes in the same scope.
	r1, err := d.CreateTerminal(context.Background(), "create")
	if err != nil || r1.Phase != "started" || r1.Terminal == nil {
		t.Fatalf("create 1: %+v %v", r1, err)
	}
	d.CloseCreation("create")
	if err := d.OpenCreation(board.MachineID, board.Session, "create2"); err != nil {
		t.Fatalf("open creation 2: %v", err)
	}
	r2, err := d.CreateTerminal(context.Background(), "create2")
	if err != nil || r2.Phase != "started" || r2.Terminal == nil {
		t.Fatalf("create 2: %+v %v", r2, err)
	}
	d.CloseCreation("create2")

	// Mount a primary view first (simulating the open agent view).
	primaryTarget := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: r1.Terminal.PaneID}
	if _, err := d.OpenTerminalView(primaryTarget, "primary-view"); err != nil {
		t.Fatalf("open primary: %v", err)
	}

	// Open two auxiliary tool-terminal views alongside the primary view.
	t1Target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: r1.Terminal.PaneID}
	t2Target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: r2.Terminal.PaneID}
	toolTok1 := toolTerminalTokenPrefix + "one"
	toolTok2 := toolTerminalTokenPrefix + "two"

	v1, err := d.OpenTerminalView(t1Target, toolTok1)
	if err != nil || v1.PaneID != r1.Terminal.PaneID {
		t.Fatalf("open tool 1: %+v %v", v1, err)
	}
	v2, err := d.OpenTerminalView(t2Target, toolTok2)
	if err != nil || v2.PaneID != r2.Terminal.PaneID {
		t.Fatalf("open tool 2: %+v %v", v2, err)
	}

	// Primary view must still be alive and resolvable.
	if _, err := d.agentView("primary-view"); err != nil {
		t.Fatalf("primary view was replaced by tool terminals: %v", err)
	}
	// Both tool views must resolve through terminalView with their own pane IDs.
	tv1, err := d.terminalView(toolTok1)
	if err != nil || tv1.PaneID != r1.Terminal.PaneID {
		t.Fatalf("terminalView 1: %v %+v", err, tv1)
	}
	tv2, err := d.terminalView(toolTok2)
	if err != nil || tv2.PaneID != r2.Terminal.PaneID {
		t.Fatalf("terminalView 2: %v %+v", err, tv2)
	}

	// Closing one tool terminal leaves primary and the other tool terminal intact.
	d.CloseAgentView(toolTok1)
	if _, err := d.terminalView(toolTok1); err == nil {
		t.Fatal("closed tool 1 still resolved")
	}
	if _, err := d.terminalView(toolTok2); err != nil {
		t.Fatalf("closing tool 1 broke tool 2: %v", err)
	}
	if _, err := d.agentView("primary-view"); err != nil {
		t.Fatalf("closing tool 1 broke primary view: %v", err)
	}

	// Closing primary view cleans up remaining tool terminals.
	d.CloseAgentView("primary-view")
	if _, err := d.terminalView(toolTok2); err == nil {
		t.Fatal("tool 2 survived primary view close")
	}
}
