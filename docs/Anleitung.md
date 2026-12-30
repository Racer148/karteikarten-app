# Karteikarten – Anleitung

Die App zeigt die Karteikarten aus deinem Obsidian-Vault auf dem iPhone und schreibt den Lernstand zurück. Das funktioniert genau wie im Plugin Spaced Repetition (SM-2-OSR). Mac und iPhone tauschen sich über dein privates GitHub-Repo aus, in dem der Vault liegt.

## 1. Schlüssel anlegen (einmal, am Mac)

1. Auf github.com oben rechts aufs Profilbild → **Settings** → ganz unten **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. Einen Namen vergeben, z. B. „Karteikarten iPhone“. Bei **Expiration** die Laufzeit wählen, etwa ein Jahr.
3. **Repository access** → **Only select repositories** → das Repo deines Vaults auswählen.
4. **Permissions** → **Repository permissions** → **Contents**: **Read and write**. Sonst nichts ändern.
5. **Generate token**. Den Schlüssel (`github_pat_…`) gleich kopieren, z. B. über die Passwörter-App auf das iPhone. GitHub zeigt ihn nur einmal.

Der Schlüssel darf nur dieses eine Repo lesen und schreiben. Läuft er ab, meldet die App „Schlüssel ungültig, neu eintragen“. Dann legst du einen neuen an und trägst ihn ein. Die App fragt dann nur nach dem neuen Schlüssel; deine noch nicht hochgeladenen Bewertungen bleiben erhalten.

## 2. App auf den Home-Bildschirm legen

1. Die Adresse der App in **Safari** öffnen.
2. **Teilen** → **Zum Home-Bildschirm** → **Hinzufügen**.
3. Die App **vom Home-Bildschirm aus** öffnen und erst dort einrichten: Repo (`benutzer/repo`) und Schlüssel eintragen, dann **Verbinden**.

Safari und die App auf dem Home-Bildschirm haben getrennte Speicher. Richtest du die App in Safari ein, kennt die Home-Bildschirm-App den Schlüssel nicht.

Nach dem ersten Laden geht alles auch offline. Bewertungen werden gesammelt und hochgeladen, sobald wieder Netz da ist.

## 3. Lernen

Die wichtigsten Erklärungen stehen auch in der App: **Einstellungen** (oben rechts auf „Heute“) → „So funktioniert es“.

**Heute** zeigt jedes laufende Fach, das Karten hat, mit den Tagen bis zur Prüfung, den fälligen Karten und den neuen für heute. Der Knopf unten startet alles zusammen: erst die fälligen, dann die neuen, das Fach mit der nächsten Prüfung zuerst.

- **Neue Karten pro Tag** rechnet die App so aus, dass du sieben Tage vor der Prüfung alle neuen Karten gesehen hast. Den Termin liest sie aus `prüfungstermin` in der `_Übersicht.md` des Fachs. Ohne Termin schlägt sie keine neuen vor.
- **Ein Fach antippen** zeigt oben „Heute dran“ (das startet der Knopf unten) und darunter alle Kapitel, das Quiz eingerückt unter seinem Kapitel. Ein Kapitel oder Quiz antippen lernt es ohne Tagesgrenze.
- **Mischen:** Der runde Knopf unten rechts bringt alle Karten einer Runde durcheinander, über Kapitel und Fächer hinweg. Er gilt für jede Runde, bis du ihn wieder ausschaltest. Welche Karten drankommen, ändert er nicht.
- **Kästen:** Im Fach oben von „Kapitel“ auf „Kästen“ umschalten. Dort liegen alle Karten danach sortiert, wie gut du sie kannst: 1 Schlecht (Abstand höchstens 1 Tag), 2 Wackelig (2 bis 3 Tage), 3 Mittel (4 bis 9), 4 Gut (10 bis 20), 5 Sicher (ab 21) und Neu. Einen oder mehrere Kästen antippen und unten starten.
  - Nur für ein Kapitel oder ein Quiz: in der Kapitelliste auf den kleinen Kästen-Knopf rechts tippen.
  - Fällige und neue Karten bewertest du wie immer, sie wandern dabei in einen anderen Kasten.
  - Karten, die noch nicht fällig sind, übst du nur („Nochmal“ oder „Gewusst“). Ihr Termin und ihr Kasten bleiben, denn zu frühes Bewerten würde den nächsten Termin viel zu weit nach hinten schieben.
- **Farben in den Listen:** Orange heißt fällig (schon gelernt, heute wiederholen), Blau neu (noch nie gelernt), Grün gelernt. Der Balken zeigt die Anteile.
- **Archiv** sind die Fächer aus dem Ordner `Archiv/`. Sie zählen auf „Heute“ nur mit, wenn du das in den Einstellungen einschaltest.
- Einen kürzeren Namen für ein Fach trägst du als `kurzname` in den Eigenschaften der `_Übersicht.md` ein.

Beim Lernen:

- **Aufdecken:** auf die Karte tippen oder „Antwort zeigen“.
- **Bewerten:** Nochmal, Schwer, Gut, Einfach. Oder wischen: nach rechts heißt Gut, nach links Nochmal. Ziehst du die Karte vor dem Loslassen zurück, passiert nichts.
- **Am Mac im Browser:** Leertaste deckt auf, die Tasten 1 bis 4 bewerten, zwei Finger auf dem Trackpad wischen.
- **Verdrückt?** Der Pfeil oben rechts holt die letzte Karte zurück, auch noch am Ende der Runde. Sobald du die Runde verlässt oder die App schließt, gilt die Bewertung.
- **Farben:** Der erste Schlüsselbegriff einer Antwort ist immer blau, der zweite orange, der dritte violett, der vierte türkis.
- **Quizfragen:** Die Möglichkeit antippen. Die App zeigt richtig oder falsch und hebt den passenden Knopf hervor; bewerten musst du selbst. Sind mehrere richtig, erst alle antippen, dann „Prüfen“. Reihenfolge und Buchstaben wechseln jedes Mal. Im Vault bleibt der Text, wie er ist.

## 4. Mac und iPhone abwechselnd nutzen

- **Faustregel:** Bevor du am Mac lernst, in Obsidian einmal **Pull** ausführen (Befehlspalette: „Obsidian Git: Pull“). Obsidian holt sich zusätzlich alle 10 Minuten den Stand von GitHub.
- Das iPhone lädt beim Öffnen der App, beim Zurückkehren in die App und nach dem Lernen. Von Hand startest du den Abgleich in den Einstellungen (oben rechts auf „Heute“) mit „Jetzt abgleichen“.
- Unter „Heute“ steht nur dann eine Zeile, wenn etwas offen ist. Ein Tipp darauf versucht es neu:
  - **3 Antworten warten**: Bewertungen sind noch nicht hochgeladen.
  - **Offline, 3 Antworten warten**: kein Netz. Lernen geht trotzdem.
  - Steht dort nichts, ist alles auf GitHub.

## 5. „Handy-Bewertung verworfen“

Lernst du dieselbe Karte auf beiden Geräten, bevor sie sich abgeglichen haben, gilt **die Bewertung, die zuerst auf GitHub ankommt**. Die andere wird nicht hineingemischt. Meist ist das die vom Mac. Die App meldet das so:

- „Karte war schon am Mac gelernt, Handy-Bewertung verworfen“: Am Mac wurde die Karte schon bewertet. Dieser Stand bleibt.
- „Karte wurde am Mac geändert oder gelöscht, Handy-Bewertung verworfen“: Der Text der Karte hat sich geändert, deshalb findet die App sie nicht mehr.

Es geht nichts kaputt. Die Karte kommt einfach zum nächsten Termin wieder.

## 6. Git-Konflikt in Obsidian

Selten bearbeiten Mac und iPhone dieselbe Zeile, bevor Obsidian gezogen hat. Dann meldet obsidian-git einen Konflikt, und in der Notiz stehen Markierungen wie diese:

```
<<<<<<< HEAD
<!--SR:!2027-01-10,17,250-->
=======
<!--SR:!2027-01-12,19,250-->
>>>>>>> origin/main
```

So löst du ihn:

1. Die Notiz öffnen und von jedem Block **eine** SR-Zeile behalten. Wenn du unsicher bist, nimm die untere (GitHub-Stand). Die Zeilen mit `<<<<<<<`, `=======` und `>>>>>>>` löschen.
2. In obsidian-git **Commit-and-sync** ausführen.

Bis der Konflikt gelöst ist, findet die App die betroffene Karte nicht. Ihre Bewertungen vom Handy werden dann verworfen und gemeldet.

## Was die App nie tut

- Sie ändert nur die Lernstand-Kommentare (`<!--SR:…-->`), keinen anderen Text.
- Sie liest nichts aus `Material/`, `Abschriften/`, `_System/Exporte/` oder Excalidraw-Dateien.
- Sie spricht nur mit `api.github.com`. Der Schlüssel bleibt auf dem iPhone.

Alle GitHub-Pages-Seiten desselben Kontos teilen sich einen Ursprung (`<konto>.github.io`) und könnten den gespeicherten Schlüssel lesen; veröffentliche unter diesem Konto daher keine weiteren Pages-Seiten mit fremdem Code oder widerrufe den Schlüssel, wenn du es doch tust.
